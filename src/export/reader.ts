import {
    INTERNAL_ROWID_ALIAS,
    isInternalSqliteTable,
    isWithoutRowidTable,
    quoteIdentifier,
} from './sql'

export type DumpQueryFn = (
    sql: string,
    params?: unknown[]
) => Promise<Record<string, unknown>[]>

export interface DumpTable {
    name: string
    sql: string
    withoutRowid: boolean
}

export interface DumpSchemaObject {
    type: 'index' | 'view' | 'trigger'
    name: string
    sql: string
}

export async function listDumpTables(query: DumpQueryFn): Promise<DumpTable[]> {
    const rows = await query(
        `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
    )

    return rows
        .filter((row) => typeof row.name === 'string')
        .filter((row) => !isInternalSqliteTable(String(row.name)))
        .map((row) => ({
            name: String(row.name),
            sql: typeof row.sql === 'string' ? row.sql : '',
            withoutRowid: isWithoutRowidTable(
                typeof row.sql === 'string' ? row.sql : ''
            ),
        }))
}

export async function listDumpSchemaObjects(
    query: DumpQueryFn
): Promise<DumpSchemaObject[]> {
    const rows = await query(
        `SELECT type, name, sql FROM sqlite_master WHERE type IN ('index', 'view', 'trigger') AND sql IS NOT NULL ORDER BY type, name`
    )

    return rows
        .filter(
            (row) =>
                typeof row.name === 'string' &&
                typeof row.sql === 'string' &&
                (row.type === 'index' ||
                    row.type === 'view' ||
                    row.type === 'trigger')
        )
        .map((row) => ({
            type: row.type as DumpSchemaObject['type'],
            name: String(row.name),
            sql: String(row.sql),
        }))
}

export async function tableExists(
    query: DumpQueryFn,
    tableName: string
): Promise<boolean> {
    const rows = await query(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
        [tableName]
    )
    return rows.length > 0
}

export async function readTableBatch(
    query: DumpQueryFn,
    table: DumpTable,
    cursor: { lastRowid: number; offset: number },
    batchSize: number
): Promise<{
    rows: Record<string, unknown>[]
    lastRowid: number
    offset: number
    done: boolean
}> {
    const quoted = quoteIdentifier(table.name)

    if (table.withoutRowid) {
        const rows = await query(`SELECT * FROM ${quoted} LIMIT ? OFFSET ?`, [
            batchSize,
            cursor.offset,
        ])
        return {
            rows,
            lastRowid: cursor.lastRowid,
            offset: cursor.offset + rows.length,
            done: rows.length < batchSize,
        }
    }

    const rows = await query(
        `SELECT rowid AS ${quoteIdentifier(
            INTERNAL_ROWID_ALIAS
        )}, * FROM ${quoted} WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`,
        [cursor.lastRowid, batchSize]
    )

    const lastRow = rows[rows.length - 1]
    const lastRowid =
        lastRow && lastRow[INTERNAL_ROWID_ALIAS] != null
            ? Number(lastRow[INTERNAL_ROWID_ALIAS])
            : cursor.lastRowid

    return {
        rows,
        lastRowid,
        offset: cursor.offset + rows.length,
        done: rows.length < batchSize,
    }
}
