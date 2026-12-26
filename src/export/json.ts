import { createResponse } from '../utils'
import { DataSource } from '../types'
import { StarbaseDBConfiguration } from '../handler'
import { executeOperation } from './index'
import { breathe, DumpRuntimeOptions, resolveDumpRuntime } from './runtime'
import { readTableBatch, tableExists, DumpTable } from './reader'
import { isWithoutRowidTable } from './sql'
import { streamFromAsyncGenerator } from './stream'

function serializeJsonValue(value: unknown): unknown {
    if (value instanceof ArrayBuffer) {
        return Array.from(new Uint8Array(value))
    }
    if (ArrayBuffer.isView(value)) {
        const view = value as ArrayBufferView
        return Array.from(
            new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
        )
    }
    return value
}

function serializeJsonRow(
    row: Record<string, unknown>
): Record<string, unknown> {
    const serialized: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(row)) {
        if (key === '__starbase_dump_rowid') {
            continue
        }
        serialized[key] = serializeJsonValue(value)
    }
    return serialized
}

function indentBlock(text: string, spaces: number): string {
    const pad = ' '.repeat(spaces)
    return text
        .split('\n')
        .map((line) => pad + line)
        .join('\n')
}

export interface JsonDumpCursor {
    lastRowid: number
    offset: number
    started: boolean
    wroteAny: boolean
    done: boolean
}

export function createJsonDumpCursor(): JsonDumpCursor {
    return {
        lastRowid: 0,
        offset: 0,
        started: false,
        wroteAny: false,
        done: false,
    }
}

export async function* generateJsonChunks(
    tableName: string,
    query: (
        sql: string,
        params?: unknown[]
    ) => Promise<Record<string, unknown>[]>,
    options: DumpRuntimeOptions & { cursor?: JsonDumpCursor } = {}
): AsyncGenerator<string, JsonDumpCursor, void> {
    const runtime = resolveDumpRuntime(options)
    let sliceStartedAt = runtime.now()
    const cursor = options.cursor ?? createJsonDumpCursor()

    if (cursor.done) {
        return cursor
    }

    const schemaRows = await query(
        `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
        [tableName]
    )
    const table: DumpTable = {
        name: tableName,
        sql: typeof schemaRows[0]?.sql === 'string' ? schemaRows[0].sql : '',
        withoutRowid: isWithoutRowidTable(
            typeof schemaRows[0]?.sql === 'string' ? schemaRows[0].sql : ''
        ),
    }

    if (!cursor.started) {
        yield '['
        cursor.started = true
    }

    while (!cursor.done) {
        const batch = await readTableBatch(
            query,
            table,
            { lastRowid: cursor.lastRowid, offset: cursor.offset },
            runtime.batchSize
        )
        cursor.lastRowid = batch.lastRowid
        cursor.offset = batch.offset

        for (const row of batch.rows) {
            const serialized = JSON.stringify(serializeJsonRow(row), null, 4)
            yield `${cursor.wroteAny ? ',' : ''}\n${indentBlock(serialized, 4)}`
            cursor.wroteAny = true
        }

        sliceStartedAt = await breathe(runtime, sliceStartedAt)

        if (batch.done) {
            cursor.done = true
        }
    }

    yield cursor.wroteAny ? '\n]' : ']'
    return cursor
}

export async function exportTableToJsonRoute(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    runtime: DumpRuntimeOptions = {}
): Promise<Response> {
    try {
        const query = async (sql: string, params?: unknown[]) =>
            (await executeOperation(
                [{ sql, params }],
                dataSource,
                config
            )) as Record<string, unknown>[]

        if (!(await tableExists(query, tableName))) {
            return createResponse(
                undefined,
                `Table '${tableName}' does not exist.`,
                404
            )
        }

        const generator = generateJsonChunks(tableName, query, runtime)
        const firstChunk = await generator.next()
        const stream = streamFromAsyncGenerator(
            (async function* () {
                if (!firstChunk.done) {
                    yield firstChunk.value ?? ''
                }
                yield* generator
            })()
        )

        return new Response(stream, {
            headers: {
                'Content-Type': 'application/json',
                'Content-Disposition': `attachment; filename="${tableName}_export.json"`,
            },
        })
    } catch (error: any) {
        console.error('JSON Export Error:', error)
        return createResponse(undefined, 'Failed to export table to JSON', 500)
    }
}
