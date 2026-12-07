import {
    createStreamingExportResponse,
    executeOperation,
    ExportStreamOptions,
    normalizeExportOptions,
    streamTableBatches,
    yieldBreathingInterval,
} from '.'
import { StarbaseDBConfiguration } from '../handler'
import { DataSource } from '../types'
import { createResponse } from '../utils'

const SIMPLE_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

function formatTableName(tableName: string): string {
    if (SIMPLE_IDENTIFIER_RE.test(tableName)) {
        return tableName
    }
    return `"${tableName.replace(/"/g, '""')}"`
}

export function formatSqlValue(value: unknown): string {
    if (value === null || value === undefined) {
        return 'NULL'
    }
    if (typeof value === 'string') {
        return `'${value.replace(/'/g, "''")}'`
    }
    if (typeof value === 'boolean') {
        return value ? '1' : '0'
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? String(value) : 'NULL'
    }
    if (typeof value === 'bigint') {
        return value.toString()
    }
    if (value instanceof Uint8Array) {
        let hex = ''
        for (let i = 0; i < value.length; i++) {
            hex += value[i].toString(16).padStart(2, '0')
        }
        return `X'${hex}'`
    }
    if (value instanceof ArrayBuffer) {
        return formatSqlValue(new Uint8Array(value))
    }
    return `'${JSON.stringify(value).replace(/'/g, "''")}'`
}

async function* generateDatabaseDumpChunks(
    tables: { name: string; sql?: string | null }[],
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options?: ExportStreamOptions
): AsyncGenerator<string, void, unknown> {
    const normalized = normalizeExportOptions(options)

    yield 'SQLite format 3\0'

    for (let tIdx = 0; tIdx < tables.length; tIdx++) {
        const tableEntry = tables[tIdx]
        const table = tableEntry.name

        if (!table || table.startsWith('sqlite_')) {
            continue
        }

        let schemaSql = tableEntry.sql ?? undefined
        if (!schemaSql) {
            const schemaResult = await executeOperation(
                [
                    {
                        sql: `SELECT sql FROM sqlite_master WHERE type='table' AND name=?;`,
                        params: [table],
                    },
                ],
                dataSource,
                config
            )
            if (
                schemaResult &&
                schemaResult.length > 0 &&
                schemaResult[0].sql
            ) {
                schemaSql = schemaResult[0].sql
            }
        }

        if (schemaSql) {
            const normalizedSchema = schemaSql.trim().endsWith(';')
                ? schemaSql.trim()
                : `${schemaSql.trim()};`
            yield `\n-- Table: ${table}\n${normalizedSchema}\n\n`
        }

        const formattedTable = formatTableName(table)

        for await (const batch of streamTableBatches(
            table,
            dataSource,
            config,
            normalized,
            schemaSql
        )) {
            let chunk = ''
            for (const row of batch) {
                const values = Object.values(row).map(formatSqlValue)
                chunk += `INSERT INTO ${formattedTable} VALUES (${values.join(', ')});\n`
            }
            if (chunk) {
                yield chunk
            }
        }

        yield '\n'

        if (tIdx < tables.length - 1) {
            await yieldBreathingInterval(normalized.breathingIntervalMs)
        }
    }
}

export async function dumpDatabaseRoute(
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options?: ExportStreamOptions
): Promise<Response> {
    try {
        const tablesResult = await executeOperation(
            [
                {
                    sql: "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';",
                },
            ],
            dataSource,
            config
        )

        const tables: { name: string; sql?: string | null }[] = (
            tablesResult || []
        ).map((row: any) => ({
            name: row.name,
            sql: row.sql,
        }))

        const encoder = new TextEncoder()
        const iterator = generateDatabaseDumpChunks(
            tables,
            dataSource,
            config,
            options
        )

        const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    const { value, done } = await iterator.next()
                    if (done) {
                        controller.close()
                        return
                    }
                    if (value.length > 0) {
                        controller.enqueue(encoder.encode(value))
                    }
                } catch (error) {
                    console.error('Database Dump Stream Error:', error)
                    controller.error(error)
                }
            },
            async cancel() {
                if (typeof iterator.return === 'function') {
                    await iterator.return()
                }
            },
        })

        return createStreamingExportResponse(
            stream,
            'database_dump.sql',
            'application/x-sqlite3'
        )
    } catch (error: any) {
        console.error('Database Dump Error:', error)
        return createResponse(undefined, 'Failed to create database dump', 500)
    }
}
