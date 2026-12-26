const INTERNAL_ROWID_ALIAS = '__starbase_dump_rowid'

export { INTERNAL_ROWID_ALIAS }

export function quoteIdentifier(name: string): string {
    return `"${String(name).replace(/"/g, '""')}"`
}

function bytesToHex(bytes: Uint8Array): string {
    let hex = ''
    for (const byte of bytes) {
        hex += byte.toString(16).padStart(2, '0')
    }
    return hex
}

function blobLiteral(bytes: Uint8Array): string {
    return `X'${bytesToHex(bytes)}'`
}

export function formatSqlLiteral(value: unknown): string {
    if (value === null || value === undefined) {
        return 'NULL'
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

    if (typeof value === 'string') {
        return `'${value.replace(/'/g, "''")}'`
    }

    if (value instanceof ArrayBuffer) {
        return blobLiteral(new Uint8Array(value))
    }

    if (ArrayBuffer.isView(value)) {
        const view = value as ArrayBufferView
        return blobLiteral(
            new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
        )
    }

    return `'${JSON.stringify(value).replace(/'/g, "''")}'`
}

export function formatInsertStatement(
    tableName: string,
    row: Record<string, unknown>
): string {
    const columns = Object.keys(row).filter(
        (column) => column !== INTERNAL_ROWID_ALIAS
    )
    const quotedColumns = columns.map(quoteIdentifier).join(', ')
    const values = columns
        .map((column) => formatSqlLiteral(row[column]))
        .join(', ')

    return `INSERT INTO ${quoteIdentifier(tableName)} (${quotedColumns}) VALUES (${values});`
}

export function ensureStatementTerminated(sql: string): string {
    const trimmed = sql.trim()
    return trimmed.endsWith(';') ? trimmed : `${trimmed};`
}

export function isWithoutRowidTable(
    schemaSql: string | null | undefined
): boolean {
    return typeof schemaSql === 'string' && /WITHOUT\s+ROWID/i.test(schemaSql)
}

export function isInternalSqliteTable(name: string): boolean {
    return name.startsWith('sqlite_')
}
