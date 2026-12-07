import { DataSource } from '../types'
import { executeTransaction } from '../operation'
import { StarbaseDBConfiguration } from '../handler'

export interface ExportStreamOptions {
    /** Number of rows fetched per paginated batch. Defaults to 500. */
    batchSize?: number
    /** Delay in milliseconds to yield between batches for Durable Object breathing room. Defaults to 0 (macrotask yield). */
    breathingIntervalMs?: number
    /** Yield to the event loop after every N batches. Defaults to 1. */
    yieldEveryBatches?: number
}

export interface NormalizedExportStreamOptions {
    batchSize: number
    breathingIntervalMs: number
    yieldEveryBatches: number
}

export const DEFAULT_EXPORT_BATCH_SIZE = 500
export const MIN_EXPORT_BATCH_SIZE = 1
export const MAX_EXPORT_BATCH_SIZE = 5000
export const DEFAULT_BREATHING_INTERVAL_MS = 0
export const MAX_BREATHING_INTERVAL_MS = 5000
export const DEFAULT_YIELD_EVERY_BATCHES = 1
export const MAX_YIELD_EVERY_BATCHES = 100

const INTERNAL_ROWID_ALIAS = '__starbase_export_rowid__'

export function normalizeExportOptions(
    options?: ExportStreamOptions
): NormalizedExportStreamOptions {
    const rawBatchSize = options?.batchSize
    const batchSize =
        typeof rawBatchSize === 'number' && Number.isFinite(rawBatchSize)
            ? Math.min(
                  MAX_EXPORT_BATCH_SIZE,
                  Math.max(MIN_EXPORT_BATCH_SIZE, Math.floor(rawBatchSize))
              )
            : DEFAULT_EXPORT_BATCH_SIZE

    const rawBreathingMs = options?.breathingIntervalMs
    const breathingIntervalMs =
        typeof rawBreathingMs === 'number' && Number.isFinite(rawBreathingMs)
            ? Math.min(
                  MAX_BREATHING_INTERVAL_MS,
                  Math.max(0, Math.floor(rawBreathingMs))
              )
            : DEFAULT_BREATHING_INTERVAL_MS

    const rawYieldEvery = options?.yieldEveryBatches
    const yieldEveryBatches =
        typeof rawYieldEvery === 'number' && Number.isFinite(rawYieldEvery)
            ? Math.min(
                  MAX_YIELD_EVERY_BATCHES,
                  Math.max(1, Math.floor(rawYieldEvery))
              )
            : DEFAULT_YIELD_EVERY_BATCHES

    return {
        batchSize,
        breathingIntervalMs,
        yieldEveryBatches,
    }
}

export function parseExportOptionsFromUrl(url: URL): ExportStreamOptions {
    const options: ExportStreamOptions = {}

    const batchSizeParam = url.searchParams.get('batchSize')
    if (batchSizeParam !== null && batchSizeParam.trim() !== '') {
        const parsed = Number(batchSizeParam)
        if (Number.isFinite(parsed)) {
            options.batchSize = parsed
        }
    }

    const breathingParam = url.searchParams.get('breathingIntervalMs')
    if (breathingParam !== null && breathingParam.trim() !== '') {
        const parsed = Number(breathingParam)
        if (Number.isFinite(parsed)) {
            options.breathingIntervalMs = parsed
        }
    }

    const yieldEveryParam = url.searchParams.get('yieldEveryBatches')
    if (yieldEveryParam !== null && yieldEveryParam.trim() !== '') {
        const parsed = Number(yieldEveryParam)
        if (Number.isFinite(parsed)) {
            options.yieldEveryBatches = parsed
        }
    }

    return options
}

export function escapeSqlIdentifier(identifier: string): string {
    return `"${identifier.replace(/"/g, '""')}"`
}

export function yieldBreathingInterval(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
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
    return results.length > 0 && Array.isArray(results[0])
        ? results[0]
        : results
}

export async function checkTableExists(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<boolean> {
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

    return Boolean(tableExistsResult && tableExistsResult.length > 0)
}

export async function getTableData(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<any[] | null> {
    try {
        const exists = await checkTableExists(tableName, dataSource, config)
        if (!exists) {
            return null
        }

        const quotedTable = escapeSqlIdentifier(tableName)
        const dataResult = await executeOperation(
            [{ sql: `SELECT * FROM ${quotedTable};` }],
            dataSource,
            config
        )
        return dataResult
    } catch (error: any) {
        console.error('Table Data Fetch Error:', error)
        throw error
    }
}

function isWithoutRowIdError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? '')
    return /no such column:\s*rowid/i.test(message)
}

function stripInternalRowId(row: Record<string, any>): Record<string, any> {
    if (!(INTERNAL_ROWID_ALIAS in row)) {
        return row
    }
    const cleaned: Record<string, any> = {}
    for (const [key, value] of Object.entries(row)) {
        if (key !== INTERNAL_ROWID_ALIAS) {
            cleaned[key] = value
        }
    }
    return cleaned
}

/**
 * Streams rows from a SQLite table in bounded batches with optional breathing
 * intervals so large (1GB-10GB) tables never load into memory at once and
 * Durable Objects can service concurrent requests between batches.
 *
 * Uses O(1) keyset pagination on `rowid` when available and transparently falls
 * back to `LIMIT ? OFFSET ?` for `WITHOUT ROWID` tables.
 */
export async function* streamTableBatches(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options?: ExportStreamOptions,
    schemaSql?: string
): AsyncGenerator<Record<string, any>[], void, unknown> {
    const { batchSize, breathingIntervalMs, yieldEveryBatches } =
        normalizeExportOptions(options)
    const quotedTable = escapeSqlIdentifier(tableName)

    let useKeyset = !(
        typeof schemaSql === 'string' && /\bWITHOUT\s+ROWID\b/i.test(schemaSql)
    )
    let lastRowId: number | bigint | null = null
    let offset = 0
    let batchCount = 0

    while (true) {
        let rawRows: Record<string, any>[]

        if (useKeyset) {
            try {
                const query =
                    lastRowId === null
                        ? {
                              sql: `SELECT rowid AS ${INTERNAL_ROWID_ALIAS}, * FROM ${quotedTable} ORDER BY rowid ASC LIMIT ?;`,
                              params: [batchSize],
                          }
                        : {
                              sql: `SELECT rowid AS ${INTERNAL_ROWID_ALIAS}, * FROM ${quotedTable} WHERE rowid > ? ORDER BY rowid ASC LIMIT ?;`,
                              params: [lastRowId, batchSize],
                          }
                rawRows = await executeOperation([query], dataSource, config)
            } catch (error) {
                if (lastRowId === null && isWithoutRowIdError(error)) {
                    useKeyset = false
                    rawRows = await executeOperation(
                        [
                            {
                                sql: `SELECT * FROM ${quotedTable} LIMIT ? OFFSET ?;`,
                                params: [batchSize, offset],
                            },
                        ],
                        dataSource,
                        config
                    )
                } else {
                    throw error
                }
            }
        } else {
            rawRows = await executeOperation(
                [
                    {
                        sql: `SELECT * FROM ${quotedTable} LIMIT ? OFFSET ?;`,
                        params: [batchSize, offset],
                    },
                ],
                dataSource,
                config
            )
        }

        if (!rawRows || rawRows.length === 0) {
            break
        }

        if (useKeyset) {
            const lastRow = rawRows[rawRows.length - 1]
            const nextCursor = lastRow?.[INTERNAL_ROWID_ALIAS]
            if (
                typeof nextCursor === 'number' ||
                typeof nextCursor === 'bigint'
            ) {
                lastRowId = nextCursor
            } else {
                // Backend or mock did not include the synthetic rowid column;
                // switch to offset pagination for any subsequent batches.
                useKeyset = false
                offset += rawRows.length
            }
            yield rawRows.map(stripInternalRowId)
        } else {
            offset += rawRows.length
            yield rawRows
        }

        if (rawRows.length < batchSize) {
            break
        }

        batchCount += 1
        if (batchCount % yieldEveryBatches === 0) {
            await yieldBreathingInterval(breathingIntervalMs)
        }
    }
}

export function createStreamingExportResponse(
    stream: ReadableStream<Uint8Array>,
    fileName: string,
    contentType: string
): Response {
    const safeFileName = fileName.replace(/[\r\n"]/g, '_')
    const headers = new Headers({
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${safeFileName}"`,
        'Cache-Control': 'no-store',
    })

    return new Response(stream, { headers })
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
