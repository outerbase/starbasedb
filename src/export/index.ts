import type { DataSource } from '../types'
import { executeTransaction } from '../operation'
import type { StarbaseDBConfiguration } from '../handler'

export interface PaginationOptions {
    batchSize?: number
    breathingSliceMs?: number
    breathingPauseMs?: number
    startOffset?: number
    nowFn?: () => number
    sleepFn?: (ms: number) => Promise<void>
}

export interface TableBatch {
    rows: Record<string, unknown>[]
    nextOffset: number
    done: boolean
}

export async function executeOperation(
    queries: { sql: string; params?: any[] }[],
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<any[]> {
    const results: any[] = (await executeTransaction({
        queries,
        isRaw: false,
        dataSource,
        config,
    })) as any[]
    // return results?.length > 0 ? results[0] : undefined
    return results.length > 0 && Array.isArray(results[0])
        ? results[0]
        : results
}

export function formatSqlIdentifier(identifier: string): string {
    if (!identifier || typeof identifier !== 'string') {
        throw new Error('SQL identifier must be a non-empty string')
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
        return identifier
    }
    return `"${identifier.replace(/"/g, '""')}"`
}

export function formatSqlValue(value: unknown): string {
    if (value === null || value === undefined) {
        return 'NULL'
    }
    if (typeof value === 'string') {
        return `'${value.replace(/'/g, "''")}'`
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? String(value) : 'NULL'
    }
    if (typeof value === 'bigint') {
        return String(value)
    }
    if (typeof value === 'boolean') {
        return value ? '1' : '0'
    }
    if (value instanceof Uint8Array) {
        let hex = ''
        for (let i = 0; i < value.length; i++) {
            hex += value[i].toString(16).padStart(2, '0')
        }
        return `X'${hex}'`
    }
    return `'${String(value).replace(/'/g, "''")}'`
}

export async function fetchTableBatch(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    offset: number,
    batchSize: number,
    queryFn: typeof executeOperation = executeOperation
): Promise<TableBatch> {
    const quotedTable = formatSqlIdentifier(tableName)
    const sql =
        offset === 0
            ? `SELECT * FROM ${quotedTable} LIMIT ${batchSize};`
            : `SELECT * FROM ${quotedTable} LIMIT ${batchSize} OFFSET ${offset};`

    const rows = await queryFn([{ sql }], dataSource, config)
    const safeRows = Array.isArray(rows) ? rows : []
    const done = safeRows.length < batchSize
    return {
        rows: safeRows,
        nextOffset: offset + safeRows.length,
        done,
    }
}

export async function* iterateTableRows(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options: PaginationOptions = {},
    queryFn: typeof executeOperation = executeOperation
): AsyncGenerator<TableBatch> {
    const batchSize = Math.max(1, options.batchSize ?? 500)
    const breathingSliceMs = options.breathingSliceMs ?? 5000
    const breathingPauseMs = options.breathingPauseMs ?? 50
    const nowFn = options.nowFn ?? Date.now
    const sleepFn =
        options.sleepFn ??
        ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

    let offset = Math.max(0, options.startOffset ?? 0)
    let sliceStart = nowFn()

    while (true) {
        const batch = await fetchTableBatch(
            tableName,
            dataSource,
            config,
            offset,
            batchSize,
            queryFn
        )
        yield batch

        if (batch.done) {
            break
        }

        offset = batch.nextOffset
        if (breathingPauseMs > 0 && nowFn() - sliceStart >= breathingSliceMs) {
            await sleepFn(breathingPauseMs)
            sliceStart = nowFn()
        } else if (breathingPauseMs > 0) {
            await sleepFn(0)
        }
    }
}

export async function getTableData(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<any[] | null> {
    try {
        // Verify if the table exists
        const tableExistsResult = await executeOperation(
            [
                {
                    sql: `SELECT name FROM sqlite_master WHERE type='table' AND name=?;`,
                    params: [tableName],
                },
            ],
            dataSource,
            config
        )

        if (!tableExistsResult || tableExistsResult.length === 0) {
            return null
        }

        // Get table data
        const dataResult = await executeOperation(
            [{ sql: `SELECT * FROM ${tableName};` }],
            dataSource,
            config
        )
        return dataResult
    } catch (error: any) {
        console.error('Table Data Fetch Error:', error)
        throw error
    }
}

export function createExportResponse(
    data: any,
    fileName: string,
    contentType: string
): Response {
    const blob = new Blob([data], { type: contentType })

    const headers = new Headers({
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${fileName}"`,
    })

    return new Response(blob, { headers })
}
