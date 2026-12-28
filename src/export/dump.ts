import { DataSource } from '../types'
import { createResponse } from '../utils'
import { executeOperation, quoteSqlIdentifier } from './index'
import { StarbaseDBConfiguration } from '../handler'

export const DEFAULT_DUMP_CHUNK_SIZE = 500
export const DEFAULT_BREATHING_INTERVAL_MS = 100
export const DEFAULT_BREATHING_PAUSE_MS = 5
export const DEFAULT_R2_PART_SIZE_BYTES = 5 * 1024 * 1024 // 5 MiB exact part size for R2 multipart
export const DEFAULT_MAX_RUN_MS = 20_000

export interface R2UploadedPartLike {
    partNumber: number
    etag: string
}

export interface R2MultipartUploadLike {
    key: string
    uploadId: string
    uploadPart(
        partNumber: number,
        value: string | ArrayBuffer | ArrayBufferView | Blob | ReadableStream
    ): Promise<R2UploadedPartLike>
    complete(uploadedParts: R2UploadedPartLike[]): Promise<unknown>
    abort(): Promise<void>
}

export interface R2BucketLike {
    createMultipartUpload(
        key: string,
        options?: { httpMetadata?: { contentType?: string } }
    ): Promise<R2MultipartUploadLike>
    resumeMultipartUpload?(key: string, uploadId: string): R2MultipartUploadLike
    get?(key: string): Promise<any>
}

export interface DumpOptions {
    chunkSize?: number
    breathingIntervalMs?: number
    breathingPauseMs?: number
    r2Bucket?: R2BucketLike
    keyPrefix?: string
    partSizeBytes?: number
    minPartBytes?: number
    callbackUrl?: string
    maxRunMs?: number
    clock?: () => number
    sleep?: (ms: number) => Promise<void>
    fetchFn?: typeof fetch
}

export interface DumpJobProgress {
    currentTable: string | null
    processedTables: number
    totalTables: number
    rowsExported: number
    partsUploaded: number
}

export interface DumpJobRecord {
    job_id: string
    status: 'pending' | 'in_progress' | 'completed' | 'failed'
    r2_key: string
    upload_id: string
    tables_json: string
    table_index: number
    row_offset: number
    rows_exported: number
    schema_written: number
    part_number: number
    uploaded_parts_json: string
    residual_base64: string
    part_size_bytes: number
    chunk_size: number
    callback_url: string | null
    error: string | null
    created_at: string
    updated_at: string
}

export interface DumpJobStatusResponse {
    status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'idle'
    jobId: string | null
    key: string | null
    error: string | null
    progress: DumpJobProgress
}

const defaultSleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms))

function bytesToBase64(bytes: Uint8Array): string {
    if (bytes.byteLength === 0) {
        return ''
    }
    let binary = ''
    const chunk = 0x8000
    for (let i = 0; i < bytes.byteLength; i += chunk) {
        binary += String.fromCharCode(
            ...bytes.subarray(i, Math.min(i + chunk, bytes.byteLength))
        )
    }
    return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
    if (!b64) {
        return new Uint8Array(0)
    }
    const binary = atob(b64)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
        out[i] = binary.charCodeAt(i)
    }
    return out
}

/**
 * Fixed-size byte accumulator for Cloudflare Workers R2 multipart uploads.
 * Guarantees every non-trailing part has the exact same byte length (partSizeBytes).
 * Only the final trailing part flushed by flushFinal() may be smaller.
 */
export class R2MultipartByteQueue {
    private chunks: Uint8Array[] = []
    private totalBuffered = 0
    private readonly encoder = new TextEncoder()
    private readonly partSizeBytes: number
    private partNumber: number
    private readonly uploadedParts: R2UploadedPartLike[]

    constructor(
        partSizeBytes: number,
        initialResidual?: Uint8Array,
        initialPartNumber = 1,
        initialUploadedParts: R2UploadedPartLike[] = []
    ) {
        this.partSizeBytes = Math.max(1, Math.floor(partSizeBytes))
        this.partNumber = initialPartNumber
        this.uploadedParts = [...initialUploadedParts]
        if (initialResidual && initialResidual.byteLength > 0) {
            this.chunks.push(initialResidual)
            this.totalBuffered = initialResidual.byteLength
        }
    }

    public get partsCount(): number {
        return this.uploadedParts.length
    }

    public get nextPartNumber(): number {
        return this.partNumber
    }

    public get parts(): R2UploadedPartLike[] {
        return [...this.uploadedParts]
    }

    public appendText(text: string): void {
        if (!text) {
            return
        }
        const encoded = this.encoder.encode(text)
        if (encoded.byteLength > 0) {
            this.chunks.push(encoded)
            this.totalBuffered += encoded.byteLength
        }
    }

    private takeExact(size: number): Uint8Array {
        const out = new Uint8Array(size)
        let offset = 0
        while (offset < size && this.chunks.length > 0) {
            const head = this.chunks[0]
            const needed = size - offset
            if (head.byteLength <= needed) {
                out.set(head, offset)
                offset += head.byteLength
                this.chunks.shift()
            } else {
                out.set(head.subarray(0, needed), offset)
                this.chunks[0] = head.subarray(needed)
                offset += needed
            }
        }
        this.totalBuffered -= size
        return out
    }

    public getResidualBytes(): Uint8Array {
        if (this.totalBuffered === 0) {
            return new Uint8Array(0)
        }
        const out = new Uint8Array(this.totalBuffered)
        let offset = 0
        for (const chunk of this.chunks) {
            out.set(chunk, offset)
            offset += chunk.byteLength
        }
        return out
    }

    public async flushFullParts(
        multipart: R2MultipartUploadLike
    ): Promise<number> {
        let uploadedNow = 0
        while (this.totalBuffered >= this.partSizeBytes) {
            const exactPart = this.takeExact(this.partSizeBytes)
            const uploaded = await multipart.uploadPart(
                this.partNumber,
                exactPart
            )
            this.uploadedParts.push(uploaded)
            this.partNumber += 1
            uploadedNow += 1
        }
        return uploadedNow
    }

    public async flushFinal(
        multipart: R2MultipartUploadLike
    ): Promise<R2UploadedPartLike[]> {
        await this.flushFullParts(multipart)
        if (this.totalBuffered > 0 || this.uploadedParts.length === 0) {
            const finalBytes = this.takeExact(this.totalBuffered)
            const uploaded = await multipart.uploadPart(
                this.partNumber,
                finalBytes
            )
            this.uploadedParts.push(uploaded)
            this.partNumber += 1
        }
        return [...this.uploadedParts]
    }
}

export function formatSqlValue(value: unknown): string {
    if (value === null || value === undefined) {
        return 'NULL'
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? String(value) : 'NULL'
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
    if (typeof value === 'string') {
        return `'${value.replace(/'/g, "''")}'`
    }
    return `'${JSON.stringify(value).replace(/'/g, "''")}'`
}

export function formatInsertStatement(
    table: string,
    row: Record<string, unknown>
): string {
    const quotedTable = quoteSqlIdentifier(table)
    const values = Object.values(row).map(formatSqlValue).join(', ')
    return `INSERT INTO ${quotedTable} VALUES (${values});\n`
}

export function formatTimestamp(date: Date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(
        date.getUTCDate()
    )}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(
        date.getUTCSeconds()
    )}`
}

function resolvePartSizeBytes(options: DumpOptions): number {
    const raw =
        options.partSizeBytes ??
        options.minPartBytes ??
        DEFAULT_R2_PART_SIZE_BYTES
    return Math.max(1, Math.floor(raw))
}

async function fetchExportableTableNames(
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<string[]> {
    const tablesResult = await executeOperation(
        [
            {
                sql: "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'tmp_%';",
            },
        ],
        dataSource,
        config
    )

    if (!tablesResult || tablesResult.length === 0) {
        return []
    }

    return tablesResult
        .map((row: { name?: string }) => row?.name)
        .filter(
            (name: string | undefined): name is string =>
                typeof name === 'string' &&
                name.length > 0 &&
                !name.startsWith('sqlite_') &&
                !name.startsWith('_cf_') &&
                !name.startsWith('tmp_')
        )
}

async function fetchTableSchema(
    table: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<string | null> {
    const schemaResult = await executeOperation(
        [
            {
                sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name=?;",
                params: [table],
            },
        ],
        dataSource,
        config
    )
    return schemaResult?.[0]?.sql ?? null
}

export async function* streamTableStatements(
    table: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options: DumpOptions = {}
): AsyncGenerator<string, void, unknown> {
    const chunkSize = Math.max(
        1,
        Math.floor(options.chunkSize ?? DEFAULT_DUMP_CHUNK_SIZE)
    )
    const breathingIntervalMs =
        options.breathingIntervalMs ?? DEFAULT_BREATHING_INTERVAL_MS
    const breathingPauseMs =
        options.breathingPauseMs ?? DEFAULT_BREATHING_PAUSE_MS
    const clock = options.clock ?? (() => Date.now())
    const sleep = options.sleep ?? defaultSleep
    const quotedTable = quoteSqlIdentifier(table)

    const schema = await fetchTableSchema(table, dataSource, config)
    if (schema) {
        yield `${schema};\n\n`
    }

    let offset = 0
    let lastBreath = clock()

    while (true) {
        const rows = await executeOperation(
            [
                {
                    sql: `SELECT * FROM ${quotedTable} LIMIT ? OFFSET ?;`,
                    params: [chunkSize, offset],
                },
            ],
            dataSource,
            config
        )

        if (!rows || rows.length === 0) {
            break
        }

        let batchSql = ''
        for (const row of rows) {
            batchSql += formatInsertStatement(table, row)
        }
        yield batchSql

        if (rows.length < chunkSize) {
            break
        }

        offset += rows.length

        if (
            breathingPauseMs > 0 &&
            clock() - lastBreath >= breathingIntervalMs
        ) {
            await sleep(breathingPauseMs)
            lastBreath = clock()
        }
    }

    yield '\n'
}

export async function ensureDumpJobsTable(
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<void> {
    await executeOperation(
        [
            {
                sql: `CREATE TABLE IF NOT EXISTS tmp_dump_jobs (
                    job_id TEXT PRIMARY KEY,
                    status TEXT NOT NULL,
                    r2_key TEXT NOT NULL,
                    upload_id TEXT NOT NULL,
                    tables_json TEXT NOT NULL,
                    table_index INTEGER NOT NULL DEFAULT 0,
                    row_offset INTEGER NOT NULL DEFAULT 0,
                    rows_exported INTEGER NOT NULL DEFAULT 0,
                    schema_written INTEGER NOT NULL DEFAULT 0,
                    part_number INTEGER NOT NULL DEFAULT 1,
                    uploaded_parts_json TEXT NOT NULL DEFAULT '[]',
                    residual_base64 TEXT NOT NULL DEFAULT '',
                    part_size_bytes INTEGER NOT NULL DEFAULT 5242880,
                    chunk_size INTEGER NOT NULL DEFAULT 500,
                    callback_url TEXT,
                    error TEXT,
                    created_at TEXT DEFAULT (datetime('now')),
                    updated_at TEXT DEFAULT (datetime('now'))
                );`,
            },
        ],
        dataSource,
        config
    )
}

function jobRowToStatus(row: DumpJobRecord | undefined): DumpJobStatusResponse {
    if (!row) {
        return {
            status: 'idle',
            jobId: null,
            key: null,
            error: null,
            progress: {
                currentTable: null,
                processedTables: 0,
                totalTables: 0,
                rowsExported: 0,
                partsUploaded: 0,
            },
        }
    }
    let tables: string[] = []
    let uploadedParts: R2UploadedPartLike[] = []
    try {
        tables = JSON.parse(row.tables_json || '[]')
    } catch {
        tables = []
    }
    try {
        uploadedParts = JSON.parse(row.uploaded_parts_json || '[]')
    } catch {
        uploadedParts = []
    }
    const processedTables = Math.min(row.table_index, tables.length)
    const currentTable =
        row.status === 'completed' ? null : (tables[row.table_index] ?? null)
    return {
        status: row.status,
        jobId: row.job_id,
        key: row.r2_key,
        error: row.error ?? null,
        progress: {
            currentTable,
            processedTables,
            totalTables: tables.length,
            rowsExported: Number(row.rows_exported || 0),
            partsUploaded: uploadedParts.length,
        },
    }
}

export async function getDumpJobStatus(
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    jobId?: string | null
): Promise<DumpJobStatusResponse> {
    await ensureDumpJobsTable(dataSource, config)
    const rows = (await executeOperation(
        [
            jobId
                ? {
                      sql: 'SELECT * FROM tmp_dump_jobs WHERE job_id = ? LIMIT 1;',
                      params: [jobId],
                  }
                : {
                      sql: 'SELECT * FROM tmp_dump_jobs ORDER BY rowid DESC LIMIT 1;',
                  },
        ],
        dataSource,
        config
    )) as DumpJobRecord[]
    return jobRowToStatus(rows?.[0])
}

async function notifyCallback(
    callbackUrl: string | null | undefined,
    payload: Record<string, unknown>,
    fetchFn: typeof fetch = fetch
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
    } catch (callbackErr) {
        console.error('Database Dump Callback Error:', callbackErr)
    }
}

export async function runDumpJobSlice(
    jobId: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    r2Bucket: R2BucketLike,
    options: DumpOptions = {}
): Promise<DumpJobStatusResponse> {
    await ensureDumpJobsTable(dataSource, config)
    const rows = (await executeOperation(
        [
            {
                sql: 'SELECT * FROM tmp_dump_jobs WHERE job_id = ? LIMIT 1;',
                params: [jobId],
            },
        ],
        dataSource,
        config
    )) as DumpJobRecord[]
    const job = rows?.[0]
    if (!job || job.status === 'completed' || job.status === 'failed') {
        return jobRowToStatus(job)
    }

    const clock = options.clock ?? (() => Date.now())
    const sleep = options.sleep ?? defaultSleep
    const fetchFn = options.fetchFn ?? fetch
    const maxRunMs = Math.max(
        1,
        Math.floor(options.maxRunMs ?? DEFAULT_MAX_RUN_MS)
    )
    const breathingIntervalMs =
        options.breathingIntervalMs ?? DEFAULT_BREATHING_INTERVAL_MS
    const breathingPauseMs =
        options.breathingPauseMs ?? DEFAULT_BREATHING_PAUSE_MS
    const sliceStart = clock()
    let lastBreath = sliceStart

    const tables: string[] = JSON.parse(job.tables_json || '[]')
    const uploadedParts: R2UploadedPartLike[] = JSON.parse(
        job.uploaded_parts_json || '[]'
    )
    const partSizeBytes = job.part_size_bytes || resolvePartSizeBytes(options)
    const chunkSize = Math.max(1, job.chunk_size || DEFAULT_DUMP_CHUNK_SIZE)
    const queue = new R2MultipartByteQueue(
        partSizeBytes,
        base64ToBytes(job.residual_base64 || ''),
        job.part_number || 1,
        uploadedParts
    )

    let tableIndex = job.table_index || 0
    let rowOffset = job.row_offset || 0
    let rowsExported = Number(job.rows_exported || 0)
    let schemaWritten = Boolean(job.schema_written)

    const multipart = r2Bucket.resumeMultipartUpload
        ? r2Bucket.resumeMultipartUpload(job.r2_key, job.upload_id)
        : null
    if (!multipart) {
        throw new Error('R2Bucket does not support resumeMultipartUpload')
    }

    try {
        let yielded = false

        while (tableIndex < tables.length) {
            const table = tables[tableIndex]
            const quotedTable = quoteSqlIdentifier(table)

            if (!schemaWritten) {
                const schema = await fetchTableSchema(table, dataSource, config)
                if (schema) {
                    queue.appendText(`${schema};\n\n`)
                }
                schemaWritten = true
            }

            while (true) {
                const batch = await executeOperation(
                    [
                        {
                            sql: `SELECT * FROM ${quotedTable} LIMIT ? OFFSET ?;`,
                            params: [chunkSize, rowOffset],
                        },
                    ],
                    dataSource,
                    config
                )

                if (!batch || batch.length === 0) {
                    queue.appendText('\n')
                    tableIndex += 1
                    rowOffset = 0
                    schemaWritten = false
                    break
                }

                let batchSql = ''
                for (const row of batch) {
                    batchSql += formatInsertStatement(table, row)
                }
                queue.appendText(batchSql)
                rowsExported += batch.length
                await queue.flushFullParts(multipart)

                if (batch.length < chunkSize) {
                    queue.appendText('\n')
                    tableIndex += 1
                    rowOffset = 0
                    schemaWritten = false
                    break
                }

                rowOffset += batch.length

                if (clock() - sliceStart >= maxRunMs) {
                    yielded = true
                    break
                }

                if (
                    breathingPauseMs > 0 &&
                    clock() - lastBreath >= breathingIntervalMs
                ) {
                    await sleep(breathingPauseMs)
                    lastBreath = clock()
                }
            }

            if (yielded) {
                break
            }

            if (
                tableIndex < tables.length &&
                clock() - sliceStart >= maxRunMs
            ) {
                yielded = true
                break
            }
        }

        if (yielded && tableIndex < tables.length) {
            const residualB64 = bytesToBase64(queue.getResidualBytes())
            await executeOperation(
                [
                    {
                        sql: `UPDATE tmp_dump_jobs
                              SET status = 'in_progress',
                                  table_index = ?,
                                  row_offset = ?,
                                  rows_exported = ?,
                                  schema_written = ?,
                                  part_number = ?,
                                  uploaded_parts_json = ?,
                                  residual_base64 = ?,
                                  updated_at = datetime('now')
                              WHERE job_id = ?;`,
                        params: [
                            tableIndex,
                            rowOffset,
                            rowsExported,
                            schemaWritten ? 1 : 0,
                            queue.nextPartNumber,
                            JSON.stringify(queue.parts),
                            residualB64,
                            jobId,
                        ],
                    },
                ],
                dataSource,
                config
            )
            if (typeof dataSource.rpc?.setAlarm === 'function') {
                await dataSource.rpc.setAlarm(Date.now() + 1000)
            }
            return getDumpJobStatus(dataSource, config, jobId)
        }

        const finalParts = await queue.flushFinal(multipart)
        await multipart.complete(finalParts)

        await executeOperation(
            [
                {
                    sql: `UPDATE tmp_dump_jobs
                          SET status = 'completed',
                              table_index = ?,
                              row_offset = 0,
                              rows_exported = ?,
                              schema_written = 0,
                              part_number = ?,
                              uploaded_parts_json = ?,
                              residual_base64 = '',
                              error = NULL,
                              updated_at = datetime('now')
                          WHERE job_id = ?;`,
                    params: [
                        tables.length,
                        rowsExported,
                        queue.nextPartNumber,
                        JSON.stringify(finalParts),
                        jobId,
                    ],
                },
            ],
            dataSource,
            config
        )

        await notifyCallback(
            job.callback_url,
            {
                status: 'completed',
                jobId,
                key: job.r2_key,
                parts: finalParts.length,
                rowsExported,
            },
            fetchFn
        )

        return getDumpJobStatus(dataSource, config, jobId)
    } catch (error: any) {
        try {
            await multipart.abort()
        } catch {
            // Ignore cleanup abort errors
        }
        const errMsg = error?.message || 'Failed to export database dump to R2'
        await executeOperation(
            [
                {
                    sql: `UPDATE tmp_dump_jobs
                          SET status = 'failed',
                              error = ?,
                              updated_at = datetime('now')
                          WHERE job_id = ?;`,
                    params: [errMsg, jobId],
                },
            ],
            dataSource,
            config
        )
        await notifyCallback(
            job.callback_url,
            {
                status: 'failed',
                jobId,
                key: job.r2_key,
                error: errMsg,
            },
            fetchFn
        )
        return getDumpJobStatus(dataSource, config, jobId)
    }
}

export async function startChunkedR2Dump(
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options: DumpOptions = {}
): Promise<DumpJobStatusResponse> {
    const r2Bucket = options.r2Bucket ?? config.r2Bucket
    if (!r2Bucket) {
        throw new Error('R2 bucket binding (DATABASE_DUMPS) is not configured')
    }

    await ensureDumpJobsTable(dataSource, config)
    const tables = await fetchExportableTableNames(dataSource, config)
    const partSizeBytes = resolvePartSizeBytes(options)
    const chunkSize = Math.max(
        1,
        Math.floor(options.chunkSize ?? DEFAULT_DUMP_CHUNK_SIZE)
    )
    const prefix = options.keyPrefix
        ? `${options.keyPrefix.replace(/\/+$/, '')}/`
        : ''
    const key = `${prefix}dump_${formatTimestamp()}.sql`
    const jobId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `dump-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

    const multipart = await r2Bucket.createMultipartUpload(key, {
        httpMetadata: { contentType: 'application/x-sqlite3' },
    })

    await executeOperation(
        [
            {
                sql: `INSERT INTO tmp_dump_jobs (
                    job_id, status, r2_key, upload_id, tables_json,
                    table_index, row_offset, rows_exported, schema_written,
                    part_number, uploaded_parts_json, residual_base64,
                    part_size_bytes, chunk_size, callback_url
                ) VALUES (?, 'in_progress', ?, ?, ?, 0, 0, 0, 0, 1, '[]', '', ?, ?, ?);`,
                params: [
                    jobId,
                    key,
                    multipart.uploadId,
                    JSON.stringify(tables),
                    partSizeBytes,
                    chunkSize,
                    options.callbackUrl ?? null,
                ],
            },
        ],
        dataSource,
        config
    )

    if (r2Bucket.resumeMultipartUpload) {
        return runDumpJobSlice(jobId, dataSource, config, r2Bucket, options)
    }

    // Fallback when R2Bucket mock only implements createMultipartUpload without resumeMultipartUpload
    const queue = new R2MultipartByteQueue(partSizeBytes)
    let rowsExported = 0
    try {
        for (const table of tables) {
            for await (const chunk of streamTableStatements(
                table,
                dataSource,
                config,
                options
            )) {
                queue.appendText(chunk)
                if (chunk.startsWith('INSERT INTO ')) {
                    rowsExported += chunk.split('\n').filter(Boolean).length
                }
                await queue.flushFullParts(multipart)
            }
        }
        const finalParts = await queue.flushFinal(multipart)
        await multipart.complete(finalParts)
        await executeOperation(
            [
                {
                    sql: `UPDATE tmp_dump_jobs
                          SET status = 'completed',
                              table_index = ?,
                              rows_exported = ?,
                              uploaded_parts_json = ?,
                              updated_at = datetime('now')
                          WHERE job_id = ?;`,
                    params: [
                        tables.length,
                        rowsExported,
                        JSON.stringify(finalParts),
                        jobId,
                    ],
                },
            ],
            dataSource,
            config
        )
        await notifyCallback(
            options.callbackUrl,
            {
                status: 'completed',
                jobId,
                key,
                parts: finalParts.length,
                rowsExported,
            },
            options.fetchFn ?? fetch
        )
        return getDumpJobStatus(dataSource, config, jobId)
    } catch (error: any) {
        await multipart.abort()
        throw error
    }
}

export async function dumpDatabaseToR2(
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    r2Bucket: R2BucketLike,
    options: DumpOptions = {}
): Promise<{ key: string; parts: number }> {
    const tables = await fetchExportableTableNames(dataSource, config)
    const prefix = options.keyPrefix
        ? `${options.keyPrefix.replace(/\/+$/, '')}/`
        : ''
    const key = `${prefix}dump_${formatTimestamp()}.sql`
    const partSizeBytes = resolvePartSizeBytes(options)
    const fetchFn = options.fetchFn ?? fetch

    const multipart = await r2Bucket.createMultipartUpload(key, {
        httpMetadata: { contentType: 'application/x-sqlite3' },
    })

    const queue = new R2MultipartByteQueue(partSizeBytes)

    try {
        for (const table of tables) {
            for await (const chunk of streamTableStatements(
                table,
                dataSource,
                config,
                options
            )) {
                queue.appendText(chunk)
                await queue.flushFullParts(multipart)
            }
        }

        const uploadedParts = await queue.flushFinal(multipart)
        await multipart.complete(uploadedParts)

        await notifyCallback(
            options.callbackUrl,
            {
                status: 'completed',
                key,
                parts: uploadedParts.length,
            },
            fetchFn
        )

        return { key, parts: uploadedParts.length }
    } catch (error) {
        try {
            await multipart.abort()
        } catch {
            // Ignore cleanup abort errors
        }
        throw error
    }
}

export async function dumpDatabaseRoute(
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options: DumpOptions = {}
): Promise<Response> {
    try {
        const r2Bucket = options.r2Bucket ?? config.r2Bucket
        if (options.r2Bucket) {
            const result = await dumpDatabaseToR2(
                dataSource,
                config,
                r2Bucket!,
                options
            )
            return createResponse(result, undefined, 200)
        }

        const tables = await fetchExportableTableNames(dataSource, config)
        const encoder = new TextEncoder()

        const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
                try {
                    for (const table of tables) {
                        for await (const chunk of streamTableStatements(
                            table,
                            dataSource,
                            config,
                            options
                        )) {
                            if (chunk.length > 0) {
                                controller.enqueue(encoder.encode(chunk))
                            }
                        }
                    }
                    controller.close()
                } catch (err) {
                    controller.error(err)
                }
            },
        })

        const headers = new Headers({
            'Content-Type': 'application/x-sqlite3',
            'Content-Disposition': `attachment; filename="dump_${formatTimestamp()}.sql"`,
        })

        return new Response(stream, { headers })
    } catch (error: any) {
        console.error('Database Dump Error:', error)
        return createResponse(
            undefined,
            'Failed to generate database dump',
            500
        )
    }
}

export async function dumpDatabaseStatusRoute(
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    jobId?: string | null
): Promise<Response> {
    try {
        const status = await getDumpJobStatus(dataSource, config, jobId)
        return createResponse(status, undefined, 200)
    } catch (error: any) {
        console.error('Database Dump Status Error:', error)
        return createResponse(
            undefined,
            'Failed to retrieve database dump status',
            500
        )
    }
}
