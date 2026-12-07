import { executeOperation } from '.'
import type { StarbaseDBConfiguration } from '../handler'
import type { DataSource } from '../types'
import { createResponse } from '../utils'

export interface DumpUploadedPart {
    partNumber: number
    etag: string
}

export interface DumpMultipartUpload {
    uploadId?: string
    uploadPart(
        partNumber: number,
        value: Uint8Array | string
    ): Promise<DumpUploadedPart>
    complete(parts: DumpUploadedPart[]): Promise<unknown>
    abort(): Promise<void>
}

export interface DumpR2Bucket {
    put(
        key: string,
        value: Uint8Array | string,
        options?: Record<string, unknown>
    ): Promise<unknown>
    createMultipartUpload?(
        key: string,
        options?: Record<string, unknown>
    ): Promise<DumpMultipartUpload>
}

export interface DumpCheckpoint {
    jobId: string
    key: string
    status: 'in_progress' | 'completed' | 'failed'
    tableNames: string[]
    tableIndex: number
    offset: number
    headerEmitted: boolean
    schemaEmitted: boolean
    uploadId?: string
    parts: DumpUploadedPart[]
    pendingChunksHex?: string
    bytesWritten: number
    callbackUrl?: string
    updatedAt: string
}

export interface DumpCheckpointStore {
    save(checkpoint: DumpCheckpoint): Promise<void>
    load(jobId: string): Promise<DumpCheckpoint | null>
}

export interface DumpDatabaseOptions {
    batchSize?: number
    breathingSliceMs?: number
    breathingPauseMs?: number
    syncBudgetMs?: number
    r2Bucket?: DumpR2Bucket
    r2PartSizeBytes?: number
    callbackUrl?: string
    fetchFn?: typeof fetch
    checkpointStore?: DumpCheckpointStore
    jobId?: string
    mode?: 'auto' | 'stream' | 'r2'
    nowFn?: () => number
    sleepFn?: (ms: number) => Promise<void>
    scheduleAlarmFn?: (whenMs: number) => Promise<void>
}

const DEFAULT_BATCH_SIZE = 500
const DEFAULT_BREATHING_SLICE_MS = 5000
const DEFAULT_BREATHING_PAUSE_MS = 50
const DEFAULT_SYNC_BUDGET_MS = 25000
const DEFAULT_R2_PART_SIZE_BYTES = 5 * 1024 * 1024
const SQLITE_HEADER = 'SQLite format 3\0'

const textEncoder = new TextEncoder()

export function formatDumpFilename(date: Date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0')
    const yyyy = date.getUTCFullYear()
    const mm = pad(date.getUTCMonth() + 1)
    const dd = pad(date.getUTCDate())
    const hh = pad(date.getUTCHours())
    const mi = pad(date.getUTCMinutes())
    const ss = pad(date.getUTCSeconds())
    return `dump_${yyyy}${mm}${dd}-${hh}${mi}${ss}.sql`
}

export function formatSqlIdentifier(identifier: string): string {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
        return identifier
    }
    return `"${identifier.replace(/"/g, '""')}"`
}

export function formatSqlLiteral(value: unknown): string {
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

export function formatInsertStatement(
    tableName: string,
    row: Record<string, unknown>
): string {
    const safeTable = formatSqlIdentifier(tableName)
    const values = Object.values(row).map(formatSqlLiteral)
    return `INSERT INTO ${safeTable} VALUES (${values.join(', ')});\n`
}

export function createInMemoryCheckpointStore(): DumpCheckpointStore {
    const store = new Map<string, DumpCheckpoint>()
    return {
        async save(checkpoint: DumpCheckpoint): Promise<void> {
            store.set(checkpoint.jobId, {
                ...checkpoint,
                tableNames: [...checkpoint.tableNames],
                parts: checkpoint.parts.map((p) => ({ ...p })),
            })
        },
        async load(jobId: string): Promise<DumpCheckpoint | null> {
            const existing = store.get(jobId)
            if (!existing) {
                return null
            }
            return {
                ...existing,
                tableNames: [...existing.tableNames],
                parts: existing.parts.map((p) => ({ ...p })),
            }
        },
    }
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function bytesToHex(bytes: Uint8Array): string {
    let hex = ''
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0')
    }
    return hex
}

function hexToBytes(hex: string): Uint8Array {
    const len = Math.floor(hex.length / 2)
    const out = new Uint8Array(len)
    for (let i = 0; i < len; i++) {
        out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    }
    return out
}

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
    let total = 0
    for (const c of chunks) {
        total += c.byteLength
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const c of chunks) {
        merged.set(c, offset)
        offset += c.byteLength
    }
    return merged
}

async function fetchTableNames(
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<string[]> {
    const tablesResult = await executeOperation(
        [{ sql: "SELECT name FROM sqlite_master WHERE type='table';" }],
        dataSource,
        config
    )
    return (tablesResult || []).map((row: any) => String(row.name))
}

async function fetchTableSchema(
    table: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<string | null> {
    const escaped = table.replace(/'/g, "''")
    const schemaResult = await executeOperation(
        [
            {
                sql: `SELECT sql FROM sqlite_master WHERE type='table' AND name='${escaped}';`,
            },
        ],
        dataSource,
        config
    )
    if (schemaResult && schemaResult.length && schemaResult[0].sql) {
        return String(schemaResult[0].sql)
    }
    return null
}

async function fetchRowsPage(
    table: string,
    offset: number,
    batchSize: number,
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<Record<string, unknown>[]> {
    const safeTable = formatSqlIdentifier(table)
    const sql =
        offset === 0
            ? `SELECT * FROM ${safeTable} LIMIT ${batchSize};`
            : `SELECT * FROM ${safeTable} LIMIT ${batchSize} OFFSET ${offset};`
    const rows = await executeOperation([{ sql }], dataSource, config)
    return Array.isArray(rows) ? rows : []
}

async function applyBreathingInterval(
    sliceStartMs: number,
    nowFn: () => number,
    breathingSliceMs: number,
    breathingPauseMs: number,
    sleepFn: (ms: number) => Promise<void>
): Promise<number> {
    const now = nowFn()
    if (now - sliceStartMs >= breathingSliceMs) {
        await sleepFn(breathingPauseMs)
        return nowFn()
    }
    return sliceStartMs
}

async function notifyCallback(
    callbackUrl: string | undefined,
    payload: Record<string, unknown>,
    fetchFn: typeof fetch
): Promise<void> {
    if (!callbackUrl) {
        return
    }
    try {
        await fetchFn(callbackUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        })
    } catch (err) {
        console.error('Database Dump Callback Error:', err)
    }
}

async function runR2DumpSlice(
    checkpoint: DumpCheckpoint,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options: DumpDatabaseOptions
): Promise<Response> {
    const bucket = options.r2Bucket
    if (!bucket) {
        return createResponse(
            undefined,
            'R2 bucket binding is required for asynchronous database dumps',
            400
        )
    }

    const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE)
    const breathingSliceMs =
        options.breathingSliceMs ?? DEFAULT_BREATHING_SLICE_MS
    const breathingPauseMs =
        options.breathingPauseMs ?? DEFAULT_BREATHING_PAUSE_MS
    const syncBudgetMs = options.syncBudgetMs ?? DEFAULT_SYNC_BUDGET_MS
    const r2PartSize = Math.max(
        1,
        options.r2PartSizeBytes ?? DEFAULT_R2_PART_SIZE_BYTES
    )
    const nowFn = options.nowFn ?? Date.now
    const sleepFn = options.sleepFn ?? defaultSleep
    const fetchFn = options.fetchFn ?? fetch
    const store = options.checkpointStore ?? createInMemoryCheckpointStore()
    const requestStart = nowFn()
    let sliceStart = requestStart

    const useMultipart = typeof bucket.createMultipartUpload === 'function'
    const multipartUpload = useMultipart
        ? await bucket.createMultipartUpload!(checkpoint.key, {
              httpMetadata: { contentType: 'application/x-sqlite3' },
          })
        : null

    if (multipartUpload?.uploadId && !checkpoint.uploadId) {
        checkpoint.uploadId = multipartUpload.uploadId
    }

    const buffered: Uint8Array[] = []
    if (checkpoint.pendingChunksHex) {
        buffered.push(hexToBytes(checkpoint.pendingChunksHex))
        checkpoint.pendingChunksHex = undefined
    }
    let bufferedBytes = buffered.reduce((acc, c) => acc + c.byteLength, 0)

    const appendText = (text: string) => {
        const bytes = textEncoder.encode(text)
        buffered.push(bytes)
        bufferedBytes += bytes.byteLength
        checkpoint.bytesWritten += bytes.byteLength
    }

    const flushParts = async (forceAll: boolean): Promise<void> => {
        if (!multipartUpload) {
            return
        }
        while (
            bufferedBytes >= r2PartSize ||
            (forceAll && bufferedBytes > 0)
        ) {
            const combined = concatUint8Arrays(buffered)
            buffered.length = 0
            const splitLen = forceAll
                ? combined.byteLength
                : Math.min(r2PartSize, combined.byteLength)
            const partSlice = combined.slice(0, splitLen)
            const remainder = combined.slice(splitLen)
            if (remainder.byteLength > 0) {
                buffered.push(remainder)
            }
            bufferedBytes = remainder.byteLength

            const partNumber = checkpoint.parts.length + 1
            const uploaded = await multipartUpload.uploadPart(
                partNumber,
                partSlice
            )
            checkpoint.parts.push(uploaded)
        }
    }

    try {
        if (!checkpoint.headerEmitted) {
            appendText(SQLITE_HEADER)
            checkpoint.headerEmitted = true
        }

        while (checkpoint.tableIndex < checkpoint.tableNames.length) {
            const table = checkpoint.tableNames[checkpoint.tableIndex]

            if (!checkpoint.schemaEmitted) {
                const schema = await fetchTableSchema(table, dataSource, config)
                if (schema) {
                    appendText(`\n-- Table: ${table}\n${schema};\n\n`)
                }
                checkpoint.schemaEmitted = true
            }

            while (true) {
                if (nowFn() - requestStart >= syncBudgetMs) {
                    await flushParts(false)
                    checkpoint.pendingChunksHex =
                        bufferedBytes > 0
                            ? bytesToHex(concatUint8Arrays(buffered))
                            : undefined
                    checkpoint.status = 'in_progress'
                    checkpoint.updatedAt = new Date(nowFn()).toISOString()
                    await store.save(checkpoint)

                    if (options.scheduleAlarmFn) {
                        await options.scheduleAlarmFn(nowFn() + breathingPauseMs)
                    } else if (
                        dataSource.rpc &&
                        typeof dataSource.rpc.setAlarm === 'function'
                    ) {
                        await dataSource.rpc.setAlarm(nowFn() + breathingPauseMs)
                    }

                    return createResponse(
                        {
                            jobId: checkpoint.jobId,
                            key: checkpoint.key,
                            status: checkpoint.status,
                            bytesWritten: checkpoint.bytesWritten,
                            tableIndex: checkpoint.tableIndex,
                            offset: checkpoint.offset,
                        },
                        undefined,
                        202
                    )
                }

                const rows = await fetchRowsPage(
                    table,
                    checkpoint.offset,
                    batchSize,
                    dataSource,
                    config
                )

                for (const row of rows) {
                    appendText(formatInsertStatement(table, row))
                }
                await flushParts(false)

                if (rows.length < batchSize) {
                    appendText('\n')
                    checkpoint.tableIndex += 1
                    checkpoint.offset = 0
                    checkpoint.schemaEmitted = false
                    break
                }

                checkpoint.offset += rows.length
                sliceStart = await applyBreathingInterval(
                    sliceStart,
                    nowFn,
                    breathingSliceMs,
                    breathingPauseMs,
                    sleepFn
                )
            }
        }

        if (multipartUpload) {
            await flushParts(true)
            await multipartUpload.complete(checkpoint.parts)
        } else {
            await bucket.put(checkpoint.key, concatUint8Arrays(buffered), {
                httpMetadata: { contentType: 'application/x-sqlite3' },
            })
        }

        checkpoint.status = 'completed'
        checkpoint.pendingChunksHex = undefined
        checkpoint.updatedAt = new Date(nowFn()).toISOString()
        await store.save(checkpoint)

        const resultPayload = {
            jobId: checkpoint.jobId,
            key: checkpoint.key,
            status: checkpoint.status,
            bytesWritten: checkpoint.bytesWritten,
            tablesExported: checkpoint.tableNames.length,
        }
        await notifyCallback(checkpoint.callbackUrl, resultPayload, fetchFn)

        return createResponse(resultPayload, undefined, 200)
    } catch (error) {
        if (multipartUpload) {
            try {
                await multipartUpload.abort()
            } catch {
                // Ignore abort errors during failure handling
            }
        }
        checkpoint.status = 'failed'
        checkpoint.updatedAt = new Date(nowFn()).toISOString()
        await store.save(checkpoint)
        throw error
    }
}

export async function resumeDatabaseDump(
    jobId: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options: DumpDatabaseOptions = {}
): Promise<Response> {
    const store = options.checkpointStore
    if (!store) {
        return createResponse(
            undefined,
            'Checkpoint store is required to resume a database dump',
            400
        )
    }

    const checkpoint = await store.load(jobId)
    if (!checkpoint) {
        return createResponse(undefined, `Dump job '${jobId}' not found`, 404)
    }

    if (checkpoint.status === 'completed') {
        return createResponse(
            {
                jobId: checkpoint.jobId,
                key: checkpoint.key,
                status: checkpoint.status,
                bytesWritten: checkpoint.bytesWritten,
                tablesExported: checkpoint.tableNames.length,
            },
            undefined,
            200
        )
    }

    return runR2DumpSlice(checkpoint, dataSource, config, options)
}

export async function dumpDatabaseRoute(
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options: DumpDatabaseOptions = {}
): Promise<Response> {
    try {
        const tables = await fetchTableNames(dataSource, config)
        const nowFn = options.nowFn ?? Date.now
        const mode = options.mode ?? 'auto'

        if (mode === 'r2') {
            const jobId =
                options.jobId ??
                `dump-${nowFn()}-${Math.random().toString(36).slice(2, 8)}`
            const key = formatDumpFilename(new Date(nowFn()))
            const checkpoint: DumpCheckpoint = {
                jobId,
                key,
                status: 'in_progress',
                tableNames: tables,
                tableIndex: 0,
                offset: 0,
                headerEmitted: false,
                schemaEmitted: false,
                parts: [],
                bytesWritten: 0,
                callbackUrl: options.callbackUrl,
                updatedAt: new Date(nowFn()).toISOString(),
            }
            return await runR2DumpSlice(checkpoint, dataSource, config, options)
        }

        const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE)
        const breathingSliceMs =
            options.breathingSliceMs ?? DEFAULT_BREATHING_SLICE_MS
        const breathingPauseMs =
            options.breathingPauseMs ?? DEFAULT_BREATHING_PAUSE_MS
        const syncBudgetMs = options.syncBudgetMs ?? DEFAULT_SYNC_BUDGET_MS
        const sleepFn = options.sleepFn ?? defaultSleep
        const requestStart = nowFn()

        let tableIndex = 0
        let offset = 0
        let headerEmitted = false
        let schemaEmitted = false
        let sliceStart = requestStart

        const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    if (!headerEmitted) {
                        controller.enqueue(textEncoder.encode(SQLITE_HEADER))
                        headerEmitted = true
                        if (tables.length === 0) {
                            controller.close()
                            return
                        }
                    }

                    if (tableIndex >= tables.length) {
                        controller.close()
                        return
                    }

                    if (nowFn() - requestStart >= syncBudgetMs) {
                        if (options.r2Bucket) {
                            const key = formatDumpFilename(new Date(nowFn()))
                            const jobId =
                                options.jobId ??
                                `dump-${nowFn()}-${Math.random().toString(36).slice(2, 8)}`
                            const checkpoint: DumpCheckpoint = {
                                jobId,
                                key,
                                status: 'in_progress',
                                tableNames: tables,
                                tableIndex,
                                offset,
                                headerEmitted: true,
                                schemaEmitted,
                                parts: [],
                                bytesWritten: 0,
                                callbackUrl: options.callbackUrl,
                                updatedAt: new Date(nowFn()).toISOString(),
                            }
                            if (options.checkpointStore) {
                                await options.checkpointStore.save(checkpoint)
                            }
                        }
                        controller.error(
                            new Error(
                                'Database dump exceeded synchronous request budget; use mode="r2" for large asynchronous exports.'
                            )
                        )
                        return
                    }

                    const table = tables[tableIndex]
                    let chunkText = ''

                    if (!schemaEmitted) {
                        const schema = await fetchTableSchema(
                            table,
                            dataSource,
                            config
                        )
                        if (schema) {
                            chunkText += `\n-- Table: ${table}\n${schema};\n\n`
                        }
                        schemaEmitted = true
                    }

                    const rows = await fetchRowsPage(
                        table,
                        offset,
                        batchSize,
                        dataSource,
                        config
                    )

                    for (const row of rows) {
                        chunkText += formatInsertStatement(table, row)
                    }

                    if (rows.length < batchSize) {
                        chunkText += '\n'
                        tableIndex += 1
                        offset = 0
                        schemaEmitted = false
                    } else {
                        offset += rows.length
                        sliceStart = await applyBreathingInterval(
                            sliceStart,
                            nowFn,
                            breathingSliceMs,
                            breathingPauseMs,
                            sleepFn
                        )
                    }

                    if (chunkText.length > 0) {
                        controller.enqueue(textEncoder.encode(chunkText))
                    }

                    if (tableIndex >= tables.length) {
                        controller.close()
                    }
                } catch (err) {
                    console.error('Database Dump Stream Error:', err)
                    controller.error(err)
                }
            },
        })

        const headers = new Headers({
            'Content-Type': 'application/x-sqlite3',
            'Content-Disposition': 'attachment; filename="database_dump.sql"',
        })

        return new Response(stream, { headers })
    } catch (error: any) {
        console.error('Database Dump Error:', error)
        return createResponse(undefined, 'Failed to create database dump', 500)
    }
}
