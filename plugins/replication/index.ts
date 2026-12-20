import type { StarbaseApp, StarbaseDBConfiguration } from '../../src/handler'
import { executeExternalQuery } from '../../src/operation'
import { StarbasePlugin } from '../../src/plugin'
import type { DataSource, QueryResult } from '../../src/types'
import { createResponse } from '../../src/utils'

export type ReplicationTable = { name: string; cursor: string }

function identifier(name: string, quote = '"') {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error('Invalid replication identifier')
    }
    return quote + name + quote
}

function sqliteValue(value: unknown) {
    if (typeof value === 'boolean') return Number(value)
    if (value instanceof Date) return value.toISOString()
    if (value instanceof Uint8Array) return Uint8Array.from(value).buffer
    if (
        value !== null &&
        typeof value === 'object' &&
        !(value instanceof ArrayBuffer)
    ) {
        return JSON.stringify(value)
    }
    return value
}

export class ReplicationPlugin extends StarbasePlugin {
    constructor(private readonly options: { tables: ReplicationTable[] }) {
        super('starbasedb:replication')
        for (const { name, cursor } of options.tables) {
            identifier(name)
            identifier(cursor)
            if (/^(tmp_|sqlite_)/i.test(name)) {
                throw new Error('Cannot replicate into a reserved table')
            }
        }
    }

    override async register(app: StarbaseApp) {
        app.post('/replication/pull', async (c) => {
            const config = c.get('config')
            if (config.role !== 'admin') {
                return createResponse(undefined, 'Admin access required', 403)
            }
            const result = await this.pull(c.get('dataSource'), config)
            return createResponse(result, undefined, 200)
        })
    }

    async pull(dataSource: DataSource, config: StarbaseDBConfiguration) {
        const { rpc, external } = dataSource
        if (
            !config.outerbaseApiKey &&
            (!external || 'connectionString' in external)
        ) {
            throw new Error(
                'Replication requires an external database or Outerbase API key'
            )
        }

        const quote = external?.dialect === 'mysql' ? '`' : '"'
        const results = []
        for (const { name, cursor } of this.options.tables) {
            // The last committed row is the checkpoint, even after a partial pull.
            const [state] = (await rpc.executeQuery({
                sql: `SELECT MAX(t.${identifier(cursor)}) AS last FROM ${identifier(name)} AS t`,
            })) as QueryResult[]
            const column = identifier(cursor, quote)
            const where = state.last === null ? '' : ` WHERE ${column} > ?`
            const rows: Record<string, unknown>[] = await executeExternalQuery({
                sql: `SELECT * FROM ${identifier(name, quote)}${where} ORDER BY ${column} ASC LIMIT 100`,
                params: state.last === null ? [] : [state.last],
                dataSource: { ...dataSource, source: 'external', cache: false },
                config,
                throwOnError: true,
            })

            let inserted = 0
            for (const row of rows) {
                if (row[cursor] == null) {
                    throw new Error('Missing replication cursor')
                }
                const columns = Object.keys(row).map((key) => identifier(key))
                const values = columns.map(() => '?').join(', ')
                const written = (await rpc.executeQuery({
                    sql: `INSERT INTO ${identifier(name)} (${columns.join(', ')}) VALUES (${values})
                          ON CONFLICT (${identifier(cursor)}) DO NOTHING RETURNING 1`,
                    params: Object.values(row).map(sqliteValue),
                })) as QueryResult[]
                inserted += written.length
            }
            results.push({ table: name, inserted })
        }
        return results
    }
}
