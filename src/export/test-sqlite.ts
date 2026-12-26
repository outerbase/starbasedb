import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

type Row = Record<string, unknown>

interface FakeTable {
    name: string
    sql: string
    columns: string[]
    rows: Row[]
    withoutRowid: boolean
}

interface FakeSchemaObject {
    type: 'index' | 'view' | 'trigger'
    name: string
    sql: string
}

function parseSqlValue(raw: string): unknown {
    const value = raw.trim()
    if (/^NULL$/i.test(value)) return null
    if (/^x'/i.test(value) && value.endsWith("'")) {
        const hex = value.slice(2, -1)
        const bytes = new Uint8Array(hex.length / 2)
        for (let i = 0; i < bytes.length; i++) {
            bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
        }
        return bytes
    }
    if (value.startsWith("'") && value.endsWith("'")) {
        return value.slice(1, -1).replace(/''/g, "'")
    }
    if (/^-?\d+(\.\d+)?$/.test(value)) {
        return Number(value)
    }
    return value
}

function splitSqlValues(input: string): unknown[] {
    const values: unknown[] = []
    let current = ''
    let inString = false

    for (let i = 0; i < input.length; i++) {
        const char = input[i]
        if (char === "'" && input[i + 1] === "'" && inString) {
            current += "''"
            i += 1
            continue
        }
        if (char === "'") {
            inString = !inString
            current += char
            continue
        }
        if (char === ',' && !inString) {
            values.push(parseSqlValue(current))
            current = ''
            continue
        }
        current += char
    }

    if (current.trim()) {
        values.push(parseSqlValue(current))
    }
    return values
}

function unquoteIdentifier(value: string): string {
    const trimmed = value.trim()
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
        return trimmed.slice(1, -1).replace(/""/g, '"')
    }
    return trimmed
}

function parseCreateTable(sql: string): {
    name: string
    columns: string[]
    withoutRowid: boolean
} {
    const match = sql.match(
        /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("(?:[^"]|"")+"|[^\s(]+)\s*\(([\s\S]*)\)/i
    )
    if (!match) {
        throw new Error(`Unable to parse CREATE TABLE: ${sql}`)
    }

    const name = unquoteIdentifier(match[1])
    const body = match[2]
    const columns: string[] = []
    let current = ''
    let inQuotes = false
    for (let i = 0; i < body.length; i++) {
        const char = body[i]
        if (char === '"') {
            inQuotes = !inQuotes
            current += char
            continue
        }
        if (char === ',' && !inQuotes) {
            const column = current.trim()
            if (column) {
                const nameMatch = column.match(/^"(?:[^"]|"")+"|^[^\s]+/)
                if (nameMatch) {
                    const name = unquoteIdentifier(nameMatch[0])
                    if (
                        ![
                            'PRIMARY',
                            'UNIQUE',
                            'CONSTRAINT',
                            'FOREIGN',
                            'CHECK',
                        ].includes(name.toUpperCase())
                    ) {
                        columns.push(name)
                    }
                }
            }
            current = ''
            continue
        }
        current += char
    }
    if (current.trim()) {
        const nameMatch = current.trim().match(/^"(?:[^"]|"")+"|^[^\s]+/)
        if (nameMatch) {
            columns.push(unquoteIdentifier(nameMatch[0]))
        }
    }

    return {
        name,
        columns,
        withoutRowid: /WITHOUT\s+ROWID/i.test(sql),
    }
}

export class FakeSqliteDatabase {
    private tables = new Map<string, FakeTable>()
    private schemaObjects: FakeSchemaObject[] = []
    public queryCount = 0

    exec(sql: string): void {
        const statements = sql
            .split(';')
            .map((statement) => statement.trim())
            .filter(Boolean)

        for (const statement of statements) {
            if (/^CREATE\s+TABLE/i.test(statement)) {
                const parsed = parseCreateTable(statement)
                this.tables.set(parsed.name, {
                    name: parsed.name,
                    sql: statement,
                    columns: parsed.columns,
                    rows: [],
                    withoutRowid: parsed.withoutRowid,
                })
                continue
            }

            if (/^CREATE\s+(UNIQUE\s+)?INDEX/i.test(statement)) {
                const nameMatch = statement.match(
                    /INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?("(?:[^"]|"")+"|[^\s]+)/i
                )
                this.schemaObjects.push({
                    type: 'index',
                    name: unquoteIdentifier(nameMatch?.[1] ?? 'idx'),
                    sql: statement,
                })
                continue
            }

            if (/^INSERT\s+INTO/i.test(statement)) {
                this.insertFromSql(statement)
                continue
            }

            throw new Error(`Unsupported exec statement: ${statement}`)
        }
    }

    insert(tableName: string, row: Row): void {
        const table = this.tables.get(tableName)
        if (!table) {
            throw new Error(`Missing table ${tableName}`)
        }

        const nextRow: Row = {}
        for (const column of table.columns) {
            nextRow[column] = column in row ? row[column] : null
        }

        if (
            table.columns.includes('id') &&
            (nextRow.id === null || nextRow.id === undefined)
        ) {
            nextRow.id = table.rows.length + 1
        }

        table.rows.push(nextRow)
    }

    private insertFromSql(statement: string): void {
        const match = statement.match(
            /INSERT\s+INTO\s+("(?:[^"]|"")+"|[^\s(]+)(?:\s*\(([^)]*)\))?\s*VALUES\s*([\s\S]+)/i
        )
        if (!match) {
            if (/DEFAULT\s+VALUES/i.test(statement)) {
                const tableName = unquoteIdentifier(
                    statement.match(
                        /INSERT\s+INTO\s+("(?:[^"]|"")+"|[^\s(]+)/i
                    )?.[1] ?? ''
                )
                this.insert(tableName, {})
                return
            }
            throw new Error(`Unable to parse INSERT: ${statement}`)
        }

        const tableName = unquoteIdentifier(match[1])
        const table = this.tables.get(tableName)
        if (!table) {
            throw new Error(`Missing table ${tableName}`)
        }

        const columns = match[2]
            ? match[2].split(',').map((column) => unquoteIdentifier(column))
            : table.columns
        const tuples = match[3].match(/\((?:[^)(]+|'([^']|'')*')*\)/g) ?? []

        for (const tuple of tuples) {
            const values = splitSqlValues(tuple.slice(1, -1))
            const row: Row = {}
            columns.forEach((column, index) => {
                row[column] = values[index]
            })
            this.insert(tableName, row)
        }
    }

    prepare(sql: string) {
        return {
            run: (...params: unknown[]) => {
                const match = sql.match(
                    /INSERT\s+INTO\s+("(?:[^"]|"")+"|[^\s(]+)\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/i
                )
                if (!match) {
                    throw new Error(`Unsupported prepared statement: ${sql}`)
                }
                const tableName = unquoteIdentifier(match[1])
                const columns = match[2]
                    .split(',')
                    .map((column) => unquoteIdentifier(column))
                const row: Row = {}
                columns.forEach((column, index) => {
                    row[column] = params[index]
                })
                this.insert(tableName, row)
            },
            all: (...params: unknown[]) => this.query(sql, params),
        }
    }

    query(sql: string, params: unknown[] = []): Row[] {
        this.queryCount += 1
        const normalized = sql.replace(/\s+/g, ' ').trim()

        if (
            /SELECT name, sql FROM sqlite_master WHERE type = 'table'/i.test(
                normalized
            )
        ) {
            return [...this.tables.values()]
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((table) => ({ name: table.name, sql: table.sql }))
        }

        if (
            /SELECT type, name, sql FROM sqlite_master WHERE type IN \('index', 'view', 'trigger'\)/i.test(
                normalized
            )
        ) {
            return this.schemaObjects.map((object) => ({ ...object }))
        }

        if (
            /SELECT name FROM sqlite_master WHERE type = 'table' AND name = \?/i.test(
                normalized
            )
        ) {
            const name = String(params[0])
            return this.tables.has(name) ? [{ name }] : []
        }

        if (
            /SELECT sql FROM sqlite_master WHERE type = 'table' AND name = \?/i.test(
                normalized
            )
        ) {
            const table = this.tables.get(String(params[0]))
            return table ? [{ sql: table.sql }] : []
        }

        const rowidMatch = normalized.match(
            /SELECT rowid AS "(__starbase_dump_rowid)", \* FROM ("(?:[^"]|"")+"|[^\s]+) WHERE rowid > \? ORDER BY rowid ASC LIMIT \?/i
        )
        if (rowidMatch) {
            const table = this.requireTable(unquoteIdentifier(rowidMatch[2]))
            const lastRowid = Number(params[0] ?? 0)
            const limit = Number(params[1] ?? table.rows.length)
            return table.rows
                .map((row, index) => ({
                    __starbase_dump_rowid: index + 1,
                    ...row,
                }))
                .filter((row) => Number(row.__starbase_dump_rowid) > lastRowid)
                .slice(0, limit)
        }

        const offsetMatch = normalized.match(
            /SELECT \* FROM ("(?:[^"]|"")+"|[^\s]+) LIMIT \? OFFSET \?/i
        )
        if (offsetMatch) {
            const table = this.requireTable(unquoteIdentifier(offsetMatch[1]))
            const limit = Number(params[0] ?? table.rows.length)
            const offset = Number(params[1] ?? 0)
            return table.rows.slice(offset, offset + limit).map((row) => ({
                ...row,
            }))
        }

        throw new Error(`Unsupported query: ${sql}`)
    }

    private requireTable(name: string): FakeTable {
        const table = this.tables.get(name)
        if (!table) {
            throw new Error(`Missing table ${name}`)
        }
        return table
    }
}

export function createSqliteTestContext(options?: { databaseSize?: number }): {
    db: FakeSqliteDatabase
    dataSource: DataSource
    config: StarbaseDBConfiguration
} {
    const db = new FakeSqliteDatabase()

    const dataSource = {
        source: 'internal',
        rpc: {
            executeQuery: async ({
                sql,
                params,
            }: {
                sql: string
                params?: unknown[]
            }) => db.query(sql, params ?? []),
            getStatistics: async () => ({
                databaseSize: options?.databaseSize ?? 1024,
                activeConnections: 0,
                recentQueries: 0,
            }),
        },
    } as unknown as DataSource

    const config: StarbaseDBConfiguration = {
        role: 'admin',
        features: { allowlist: false, rls: false, rest: true },
    }

    return { db, dataSource, config }
}
