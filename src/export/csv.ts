import { createResponse } from '../utils'
import { DataSource } from '../types'
import { StarbaseDBConfiguration } from '../handler'
import { executeOperation } from './index'
import { breathe, DumpRuntimeOptions, resolveDumpRuntime } from './runtime'
import { readTableBatch, tableExists, DumpTable } from './reader'
import { isWithoutRowidTable } from './sql'
import { streamFromAsyncGenerator } from './stream'

function csvEscape(value: unknown): string {
    if (value === null || value === undefined) {
        return ''
    }

    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        const bytes =
            value instanceof ArrayBuffer
                ? new Uint8Array(value)
                : new Uint8Array(
                      (value as ArrayBufferView).buffer,
                      (value as ArrayBufferView).byteOffset,
                      (value as ArrayBufferView).byteLength
                  )
        return `"${Array.from(bytes)
            .map((byte) => byte.toString(16).padStart(2, '0'))
            .join('')}"`
    }

    const text = String(value)
    if (
        text.includes(',') ||
        text.includes('"') ||
        text.includes('\n') ||
        text.includes('\r')
    ) {
        return `"${text.replace(/"/g, '""')}"`
    }
    return text
}

export interface CsvDumpCursor {
    lastRowid: number
    offset: number
    headers: string[] | null
    done: boolean
}

export function createCsvDumpCursor(): CsvDumpCursor {
    return { lastRowid: 0, offset: 0, headers: null, done: false }
}

export async function* generateCsvChunks(
    tableName: string,
    query: (
        sql: string,
        params?: unknown[]
    ) => Promise<Record<string, unknown>[]>,
    options: DumpRuntimeOptions & { cursor?: CsvDumpCursor } = {}
): AsyncGenerator<string, CsvDumpCursor, void> {
    const runtime = resolveDumpRuntime(options)
    let sliceStartedAt = runtime.now()
    const cursor = options.cursor ?? createCsvDumpCursor()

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

    while (!cursor.done) {
        const batch = await readTableBatch(
            query,
            table,
            { lastRowid: cursor.lastRowid, offset: cursor.offset },
            runtime.batchSize
        )
        cursor.lastRowid = batch.lastRowid
        cursor.offset = batch.offset

        if (!cursor.headers && batch.rows.length) {
            cursor.headers = Object.keys(batch.rows[0]).filter(
                (column) => column !== '__starbase_dump_rowid'
            )
            yield cursor.headers.map(csvEscape).join(',') + '\n'
        }

        if (batch.rows.length && cursor.headers) {
            const headers = cursor.headers
            const lines = batch.rows.map((row) =>
                headers.map((header) => csvEscape(row[header])).join(',')
            )
            yield lines.join('\n') + '\n'
        }

        sliceStartedAt = await breathe(runtime, sliceStartedAt)

        if (batch.done) {
            cursor.done = true
        }
    }

    return cursor
}

export async function exportTableToCsvRoute(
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

        const generator = generateCsvChunks(tableName, query, runtime)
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
                'Content-Type': 'text/csv',
                'Content-Disposition': `attachment; filename="${tableName}_export.csv"`,
            },
        })
    } catch (error: any) {
        console.error('CSV Export Error:', error)
        return createResponse(undefined, 'Failed to export table to CSV', 500)
    }
}
