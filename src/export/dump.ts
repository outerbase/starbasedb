import { executeOperation, tableBatches, createExportResponse } from '.'
import { StarbaseDBConfiguration } from '../handler'
import { DataSource } from '../types'
import { createResponse } from '../utils'

async function* dumpChunks(
    tables: { name: string }[],
    dataSource: DataSource,
    config: StarbaseDBConfiguration
) {
    yield 'SQLite format 3\0'
    for (const { name: table } of tables) {
        const schema = await executeOperation(
            [
                {
                    sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name=?;",
                    params: [table],
                },
            ],
            dataSource,
            config
        )
        if (schema.length) {
            yield `\n-- Table: ${table}\n${schema[0].sql};\n\n`
        }
        for await (const rows of tableBatches(table, dataSource, config)) {
            let chunk = ''
            for (const row of rows) {
                const values = Object.values(row).map((value) =>
                    typeof value === 'string'
                        ? `'${value.replace(/'/g, "''")}'`
                        : (value ?? 'NULL')
                )
                chunk += `INSERT INTO ${table} VALUES (${values.join(', ')});\n`
            }
            yield chunk
        }
        yield '\n'
    }
}

export async function dumpDatabaseRoute(
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<Response> {
    try {
        // Get all table names
        const tablesResult = await executeOperation(
            [{ sql: "SELECT name FROM sqlite_master WHERE type='table';" }],
            dataSource,
            config
        )

        return createExportResponse(
            dumpChunks(tablesResult, dataSource, config),
            'database_dump.sql',
            'application/x-sqlite3'
        )
    } catch (error: any) {
        console.error('Database Dump Error:', error)
        return createResponse(undefined, 'Failed to create database dump', 500)
    }
}
