import { executeOperation } from '.'
import { StarbaseDBConfiguration } from '../handler'
import { DataSource } from '../types'
import { createResponse } from '../utils'

const BATCH_SIZE = 1000

export async function dumpDatabaseRoute(
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<Response> {
    const { readable, writable } = new TransformStream()
    const writer = writable.getWriter()
    const encoder = new TextEncoder()

    const streamDump = async () => {
        try {
            // 1. SQLite Header
            await writer.write(encoder.encode('SQLite format 3\0'))

            // 2. Get all table names
            const tablesResult = await executeOperation(
                [{ sql: "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';" }],
                dataSource,
                config
            )
            const tables = tablesResult.map((row: any) => row.name)

            for (const table of tables) {
                // 3. Get table schema
                const schemaResult = await executeOperation(
                    [{ sql: `SELECT sql FROM sqlite_master WHERE type='table' AND name='${table}';` }],
                    dataSource,
                    config
                )

                if (schemaResult.length) {
                    const schema = schemaResult[0].sql
                    await writer.write(encoder.encode(`\n\n-- Table: ${table}\n${schema};\n`))
                }

                // 4. Batch fetch table data (Pagination)
                let offset = 0
                while (true) {
                    const dataResult = await executeOperation(
                        [{ sql: `SELECT * FROM ${table} LIMIT ${BATCH_SIZE} OFFSET ${offset};` }],
                        dataSource,
                        config
                    )

                    if (dataResult.length === 0) break

                    for (const row of dataResult) {
                        const keys = Object.keys(row)
                        const values = keys.map((key) => {
                            const value = row[key]
                            if (value === null) return 'NULL'
                            if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`
                            if (typeof value === 'boolean') return value ? '1' : '0'
                            return value
                        })
                        await writer.write(
                            encoder.encode(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${values.join(', ')});\n`)
                        )
                    }

                    offset += BATCH_SIZE
                    if (dataResult.length < BATCH_SIZE) break
                }
            }

            await writer.write(encoder.encode('\n'))
            await writer.close()
        } catch (error: any) {
            console.error('Database Dump Streaming Error:', error)
            // Note: In a streaming response, we can't change the status code once headers are sent.
            // But we can abort the stream.
            await writer.abort(error)
        }
    }

    // Start background streaming
    streamDump()

    return new Response(readable, {
        headers: {
            'Content-Type': 'application/x-sqlite3',
            'Content-Disposition': 'attachment; filename="database_dump.sql"',
            'Transfer-Encoding': 'chunked',
            'X-Content-Type-Options': 'nosniff',
        },
    })
}
