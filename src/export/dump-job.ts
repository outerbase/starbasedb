import {
    createSqlDumpCursor,
    generateSqlDumpChunks,
    SqlDumpCursor,
} from './dump-engine'
import { createCsvDumpCursor, CsvDumpCursor, generateCsvChunks } from './csv'
import {
    createJsonDumpCursor,
    generateJsonChunks,
    JsonDumpCursor,
} from './json'
import { DumpQueryFn, listDumpTables } from './reader'
import {
    DEFAULT_ASYNC_SLICE_MS,
    DO_STORAGE_CHUNK_BYTES,
    DUMP_ACTIVE_JOB_KEY,
    DUMP_JOB_STORAGE_PREFIX,
    dumpFilename,
    DumpRuntimeOptions,
    isHttpUrl,
    R2_MIN_PART_SIZE_BYTES,
    resolveDumpRuntime,
} from './runtime'

export type DumpJobFormat = 'sql' | 'csv' | 'json'
export type DumpJobStatus = 'queued' | 'running' | 'complete' | 'failed'

export interface DumpJobRecord {
    id: string
    status: DumpJobStatus
    format: DumpJobFormat
    tableName?: string
    filename: string
    objectKey: string
    callbackUrl?: string
    createdAt: number
    updatedAt: number
    bytesWritten: number
    rowsWritten: number
    error?: string
    uploadId?: string
    nextPartNumber: number
    pendingBytes: number
    pendingChunkCount: number
    uploadedPartCount: number
    uploadedPartChunkCount: number
    cursor?: SqlDumpCursor
    csvCursor?: CsvDumpCursor
    jsonCursor?: JsonDumpCursor
}

export interface DumpJobPublicStatus {
    dumpId: string
    status: DumpJobStatus
    format: DumpJobFormat
    filename: string
    bytesWritten: number
    rowsWritten: number
    createdAt: number
    updatedAt: number
    error?: string
    downloadPath?: string
    statusPath: string
}

export interface DumpStorageAdapter {
    get<T>(key: string): Promise<T | undefined>
    put(key: string, value: unknown): Promise<void>
    delete(keys: string | string[]): Promise<void>
    setAlarm(scheduledTime: number): Promise<void>
}

export interface DumpBucketAdapter {
    createMultipartUpload(
        key: string,
        options?: { httpMetadata?: { contentType?: string } }
    ): Promise<DumpMultipartUpload>
    resumeMultipartUpload(key: string, uploadId: string): DumpMultipartUpload
    put(
        key: string,
        value: ArrayBuffer | Uint8Array | string,
        options?: { httpMetadata?: { contentType?: string } }
    ): Promise<unknown>
    get(key: string): Promise<{
        body: ReadableStream | null
        httpMetadata?: { contentType?: string }
        size?: number
    } | null>
}

export interface DumpMultipartUpload {
    uploadId: string
    key: string
    uploadPart(
        partNumber: number,
        value: ArrayBuffer | Uint8Array | string
    ): Promise<{ partNumber: number; etag: string }>
    complete(parts: { partNumber: number; etag: string }[]): Promise<unknown>
    abort(): Promise<void>
}

export interface DumpJobRuntime extends DumpRuntimeOptions {
    sliceMs?: number
    partSizeBytes?: number
    fetchFn?: typeof fetch
}

function jobKey(id: string): string {
    return `${DUMP_JOB_STORAGE_PREFIX}${id}`
}

function pendingKey(id: string, index: number): string {
    return `${DUMP_JOB_STORAGE_PREFIX}${id}:pending:${index}`
}

function partsKey(id: string, index: number): string {
    return `${DUMP_JOB_STORAGE_PREFIX}${id}:parts:${index}`
}

function contentTypeFor(format: DumpJobFormat): string {
    if (format === 'csv') return 'text/csv'
    if (format === 'json') return 'application/json'
    return 'application/sql'
}

export function toPublicDumpStatus(job: DumpJobRecord): DumpJobPublicStatus {
    return {
        dumpId: job.id,
        status: job.status,
        format: job.format,
        filename: job.filename,
        bytesWritten: job.bytesWritten,
        rowsWritten: job.rowsWritten,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        error: job.error,
        downloadPath:
            job.status === 'complete'
                ? `/export/dump/${job.id}/download`
                : undefined,
        statusPath: `/export/dump/${job.id}`,
    }
}

async function loadJob(
    storage: DumpStorageAdapter,
    id: string
): Promise<DumpJobRecord | undefined> {
    return storage.get<DumpJobRecord>(jobKey(id))
}

async function saveJob(
    storage: DumpStorageAdapter,
    job: DumpJobRecord
): Promise<void> {
    job.updatedAt = Date.now()
    await storage.put(jobKey(job.id), job)
}

async function loadPending(
    storage: DumpStorageAdapter,
    job: DumpJobRecord
): Promise<Uint8Array> {
    if (!job.pendingChunkCount || !job.pendingBytes) {
        return new Uint8Array()
    }

    const chunks: Uint8Array[] = []
    for (let i = 0; i < job.pendingChunkCount; i++) {
        const chunk = await storage.get<Uint8Array | ArrayBuffer | number[]>(
            pendingKey(job.id, i)
        )
        if (!chunk) {
            continue
        }
        if (chunk instanceof Uint8Array) {
            chunks.push(chunk)
        } else if (chunk instanceof ArrayBuffer) {
            chunks.push(new Uint8Array(chunk))
        } else if (Array.isArray(chunk)) {
            chunks.push(Uint8Array.from(chunk))
        }
    }

    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    const pending = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        pending.set(chunk, offset)
        offset += chunk.byteLength
    }
    return pending.subarray(0, job.pendingBytes)
}

async function savePending(
    storage: DumpStorageAdapter,
    job: DumpJobRecord,
    pending: Uint8Array
): Promise<void> {
    const previousCount = job.pendingChunkCount
    const chunkCount = pending.byteLength
        ? Math.ceil(pending.byteLength / DO_STORAGE_CHUNK_BYTES)
        : 0

    for (let i = 0; i < chunkCount; i++) {
        const start = i * DO_STORAGE_CHUNK_BYTES
        const slice = pending.subarray(
            start,
            Math.min(start + DO_STORAGE_CHUNK_BYTES, pending.byteLength)
        )
        await storage.put(pendingKey(job.id, i), slice)
    }

    for (let i = chunkCount; i < previousCount; i++) {
        await storage.delete(pendingKey(job.id, i))
    }

    job.pendingBytes = pending.byteLength
    job.pendingChunkCount = chunkCount
}

async function loadUploadedParts(
    storage: DumpStorageAdapter,
    job: DumpJobRecord
): Promise<{ partNumber: number; etag: string }[]> {
    const parts: { partNumber: number; etag: string }[] = []
    for (let i = 0; i < job.uploadedPartChunkCount; i++) {
        const chunk =
            (await storage.get<{ partNumber: number; etag: string }[]>(
                partsKey(job.id, i)
            )) ?? []
        parts.push(...chunk)
    }
    return parts
}

async function saveUploadedParts(
    storage: DumpStorageAdapter,
    job: DumpJobRecord,
    parts: { partNumber: number; etag: string }[]
): Promise<void> {
    const chunkSize = 50
    const chunkCount = parts.length ? Math.ceil(parts.length / chunkSize) : 0
    const previousCount = job.uploadedPartChunkCount

    for (let i = 0; i < chunkCount; i++) {
        await storage.put(
            partsKey(job.id, i),
            parts.slice(i * chunkSize, (i + 1) * chunkSize)
        )
    }

    for (let i = chunkCount; i < previousCount; i++) {
        await storage.delete(partsKey(job.id, i))
    }

    job.uploadedPartCount = parts.length
    job.uploadedPartChunkCount = chunkCount
}

async function cleanupJobArtifacts(
    storage: DumpStorageAdapter,
    job: DumpJobRecord
): Promise<void> {
    const keys: string[] = []
    for (let i = 0; i < job.pendingChunkCount; i++) {
        keys.push(pendingKey(job.id, i))
    }
    for (let i = 0; i < job.uploadedPartChunkCount; i++) {
        keys.push(partsKey(job.id, i))
    }
    if (keys.length) {
        await storage.delete(keys)
    }
    job.pendingBytes = 0
    job.pendingChunkCount = 0
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
    const merged = new Uint8Array(left.byteLength + right.byteLength)
    merged.set(left, 0)
    merged.set(right, left.byteLength)
    return merged
}

async function notifyCallback(
    job: DumpJobRecord,
    fetchFn: typeof fetch
): Promise<void> {
    if (!job.callbackUrl) {
        return
    }

    try {
        await fetchFn(job.callbackUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(toPublicDumpStatus(job)),
        })
    } catch (error) {
        console.error('Dump callback notification failed:', error)
    }
}

async function* generateJobChunks(
    job: DumpJobRecord,
    query: DumpQueryFn,
    runtime: DumpRuntimeOptions
): AsyncGenerator<string, void, void> {
    if (job.format === 'sql') {
        if (!job.cursor) {
            job.cursor = createSqlDumpCursor()
        }
        const generator = generateSqlDumpChunks(query, {
            ...runtime,
            cursor: job.cursor,
        })
        while (true) {
            const { value, done } = await generator.next()
            if (done) {
                job.cursor = value
                return
            }
            yield value
        }
    }

    if (!job.tableName) {
        throw new Error('Table name is required for CSV and JSON dumps.')
    }

    if (job.format === 'csv') {
        if (!job.csvCursor) {
            job.csvCursor = createCsvDumpCursor()
        }
        const generator = generateCsvChunks(job.tableName, query, {
            ...runtime,
            cursor: job.csvCursor,
        })
        while (true) {
            const { value, done } = await generator.next()
            if (done) {
                job.csvCursor = value
                return
            }
            yield value
        }
    }

    if (!job.jsonCursor) {
        job.jsonCursor = createJsonDumpCursor()
    }
    const generator = generateJsonChunks(job.tableName, query, {
        ...runtime,
        cursor: job.jsonCursor,
    })
    while (true) {
        const { value, done } = await generator.next()
        if (done) {
            job.jsonCursor = value
            return
        }
        yield value
    }
}

export async function startDumpJob(opts: {
    storage: DumpStorageAdapter
    bucket: DumpBucketAdapter
    query: DumpQueryFn
    format?: DumpJobFormat
    tableName?: string
    callbackUrl?: string
    runtime?: DumpJobRuntime
}): Promise<DumpJobRecord> {
    const format = opts.format ?? 'sql'
    if (opts.callbackUrl && !isHttpUrl(opts.callbackUrl)) {
        throw new Error('callbackUrl must be an HTTP or HTTPS URL.')
    }

    if ((format === 'csv' || format === 'json') && !opts.tableName) {
        throw new Error('tableName is required for CSV and JSON dump jobs.')
    }

    const activeId = await opts.storage.get<string>(DUMP_ACTIVE_JOB_KEY)
    if (activeId) {
        const activeJob = await loadJob(opts.storage, activeId)
        if (
            activeJob &&
            (activeJob.status === 'queued' || activeJob.status === 'running')
        ) {
            return activeJob
        }
    }

    const id = crypto.randomUUID()
    const filename = dumpFilename(format, new Date(), opts.tableName)
    const job: DumpJobRecord = {
        id,
        status: 'queued',
        format,
        tableName: opts.tableName,
        filename,
        objectKey: filename,
        callbackUrl: opts.callbackUrl,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        bytesWritten: 0,
        rowsWritten: 0,
        nextPartNumber: 1,
        pendingBytes: 0,
        pendingChunkCount: 0,
        uploadedPartCount: 0,
        uploadedPartChunkCount: 0,
        cursor:
            format === 'sql'
                ? createSqlDumpCursor(await listDumpTables(opts.query))
                : undefined,
        csvCursor: format === 'csv' ? createCsvDumpCursor() : undefined,
        jsonCursor: format === 'json' ? createJsonDumpCursor() : undefined,
    }

    const multipart = await opts.bucket.createMultipartUpload(job.objectKey, {
        httpMetadata: { contentType: contentTypeFor(format) },
    })
    job.uploadId = multipart.uploadId

    await saveJob(opts.storage, job)
    await opts.storage.put(DUMP_ACTIVE_JOB_KEY, job.id)
    await opts.storage.setAlarm(Date.now() + 1000)

    return job
}

export async function getDumpJob(
    storage: DumpStorageAdapter,
    id: string
): Promise<DumpJobRecord | undefined> {
    return loadJob(storage, id)
}

export async function processDumpJobSlice(opts: {
    storage: DumpStorageAdapter
    bucket: DumpBucketAdapter
    query: DumpQueryFn
    jobId?: string
    runtime?: DumpJobRuntime
}): Promise<DumpJobRecord | undefined> {
    const runtime = resolveDumpRuntime(opts.runtime)
    const sliceMs = opts.runtime?.sliceMs ?? DEFAULT_ASYNC_SLICE_MS
    const partSize = opts.runtime?.partSizeBytes ?? R2_MIN_PART_SIZE_BYTES
    const fetchFn = opts.runtime?.fetchFn ?? fetch
    const encoder = new TextEncoder()

    const jobId =
        opts.jobId ?? (await opts.storage.get<string>(DUMP_ACTIVE_JOB_KEY))
    if (!jobId) {
        return undefined
    }

    const job = await loadJob(opts.storage, jobId)
    if (!job) {
        return undefined
    }

    if (job.status === 'complete' || job.status === 'failed') {
        return job
    }

    if (!job.uploadId) {
        job.status = 'failed'
        job.error = 'Dump job is missing an R2 multipart upload id.'
        await saveJob(opts.storage, job)
        await notifyCallback(job, fetchFn)
        return job
    }

    job.status = 'running'
    await saveJob(opts.storage, job)

    const multipart = opts.bucket.resumeMultipartUpload(
        job.objectKey,
        job.uploadId
    )
    let pending = await loadPending(opts.storage, job)
    let uploadedParts = await loadUploadedParts(opts.storage, job)
    const startedAt = runtime.now()

    const flushPart = async (forceLast: boolean) => {
        if (!pending.byteLength) {
            return
        }
        if (!forceLast && pending.byteLength < partSize) {
            return
        }

        const uploaded = await multipart.uploadPart(job.nextPartNumber, pending)
        uploadedParts.push({
            partNumber: uploaded.partNumber,
            etag: uploaded.etag,
        })
        job.nextPartNumber += 1
        job.bytesWritten += pending.byteLength
        pending = new Uint8Array()
        await saveUploadedParts(opts.storage, job, uploadedParts)
        await savePending(opts.storage, job, pending)
        await saveJob(opts.storage, job)
    }

    try {
        const generator = generateJobChunks(job, opts.query, {
            ...opts.runtime,
            sleep: async (ms) => {
                await runtime.sleep(ms)
            },
        })

        let finished = false
        while (true) {
            if (runtime.now() - startedAt >= sliceMs) {
                break
            }

            const { value, done } = await generator.next()
            if (done) {
                finished = true
                break
            }

            pending = concatBytes(pending, encoder.encode(value))
            if (pending.byteLength >= partSize) {
                await flushPart(false)
            }
        }

        if (!finished) {
            await generator.return(undefined)
            await savePending(opts.storage, job, pending)
            await saveJob(opts.storage, job)
            await opts.storage.setAlarm(Date.now() + 1000)
            return job
        }

        await flushPart(true)

        if (uploadedParts.length === 0) {
            await multipart.abort()
            await opts.bucket.put(job.objectKey, new Uint8Array(), {
                httpMetadata: { contentType: contentTypeFor(job.format) },
            })
        } else {
            await multipart.complete(uploadedParts)
        }

        job.status = 'complete'
        await cleanupJobArtifacts(opts.storage, job)
        await saveJob(opts.storage, job)
        await opts.storage.delete(DUMP_ACTIVE_JOB_KEY)
        await notifyCallback(job, fetchFn)
        return job
    } catch (error: any) {
        console.error('Dump job failed:', error)
        try {
            await multipart.abort()
        } catch (abortError) {
            console.error('Failed to abort multipart dump upload:', abortError)
        }
        job.status = 'failed'
        job.error = error?.message || 'Dump job failed'
        await cleanupJobArtifacts(opts.storage, job)
        await saveJob(opts.storage, job)
        await opts.storage.delete(DUMP_ACTIVE_JOB_KEY)
        await notifyCallback(job, fetchFn)
        return job
    }
}

export async function continueActiveDumpJob(opts: {
    storage: DumpStorageAdapter
    bucket?: DumpBucketAdapter
    query: DumpQueryFn
    runtime?: DumpJobRuntime
}): Promise<boolean> {
    const activeId = await opts.storage.get<string>(DUMP_ACTIVE_JOB_KEY)
    if (!activeId) {
        return false
    }

    if (!opts.bucket) {
        const job = await loadJob(opts.storage, activeId)
        if (job && (job.status === 'queued' || job.status === 'running')) {
            job.status = 'failed'
            job.error =
                'DUMP_BUCKET R2 binding is required to continue the dump.'
            await saveJob(opts.storage, job)
            await opts.storage.delete(DUMP_ACTIVE_JOB_KEY)
        }
        return false
    }

    const job = await processDumpJobSlice({
        storage: opts.storage,
        bucket: opts.bucket,
        query: opts.query,
        jobId: activeId,
        runtime: opts.runtime,
    })

    return !!job && (job.status === 'queued' || job.status === 'running')
}
