import { describe, expect, it, vi } from 'vitest'
import {
    continueActiveDumpJob,
    DumpBucketAdapter,
    DumpStorageAdapter,
    processDumpJobSlice,
    startDumpJob,
} from './dump-job'
import { collectSqlDump } from './dump-engine'
import { DUMP_ACTIVE_JOB_KEY } from './runtime'
import { FakeSqliteDatabase } from './test-sqlite'

class MemoryStorage implements DumpStorageAdapter {
    private values = new Map<string, unknown>()
    public alarms: number[] = []

    async get<T>(key: string): Promise<T | undefined> {
        return this.values.get(key) as T | undefined
    }

    async put(key: string, value: unknown): Promise<void> {
        this.values.set(key, value)
    }

    async delete(keys: string | string[]): Promise<void> {
        for (const key of Array.isArray(keys) ? keys : [keys]) {
            this.values.delete(key)
        }
    }

    async setAlarm(scheduledTime: number): Promise<void> {
        this.alarms.push(scheduledTime)
    }
}

class MemoryBucket implements DumpBucketAdapter {
    public objects = new Map<string, Uint8Array>()
    private uploads = new Map<
        string,
        { key: string; parts: Map<number, Uint8Array> }
    >()

    async createMultipartUpload(key: string) {
        const uploadId = `upload-${this.uploads.size + 1}`
        this.uploads.set(uploadId, { key, parts: new Map() })
        return this.resumeMultipartUpload(key, uploadId)
    }

    resumeMultipartUpload(key: string, uploadId: string) {
        const uploads = this.uploads
        const objects = this.objects
        return {
            key,
            uploadId,
            uploadPart: async (partNumber: number, value: Uint8Array) => {
                const upload = uploads.get(uploadId)
                if (!upload) {
                    throw new Error('missing upload')
                }
                const bytes =
                    value instanceof Uint8Array
                        ? value
                        : new Uint8Array(value as ArrayBuffer)
                upload.parts.set(partNumber, bytes)
                return { partNumber, etag: `etag-${partNumber}` }
            },
            complete: async (parts: { partNumber: number; etag: string }[]) => {
                const upload = uploads.get(uploadId)
                if (!upload) {
                    throw new Error('missing upload')
                }
                const chunks = parts.map(
                    (part) => upload.parts.get(part.partNumber) as Uint8Array
                )
                const total = chunks.reduce(
                    (sum, chunk) => sum + chunk.byteLength,
                    0
                )
                const merged = new Uint8Array(total)
                let offset = 0
                for (const chunk of chunks) {
                    merged.set(chunk, offset)
                    offset += chunk.byteLength
                }
                objects.set(key, merged)
                uploads.delete(uploadId)
                return { key }
            },
            abort: async () => {
                uploads.delete(uploadId)
            },
        }
    }

    async put(key: string, value: ArrayBuffer | Uint8Array | string) {
        const bytes =
            typeof value === 'string'
                ? new TextEncoder().encode(value)
                : value instanceof Uint8Array
                  ? value
                  : new Uint8Array(value)
        this.objects.set(key, bytes)
    }

    async get(key: string) {
        const value = this.objects.get(key)
        if (!value) {
            return null
        }
        return {
            body: new Response(value).body,
            size: value.byteLength,
        }
    }
}

function sqliteQuery(db: FakeSqliteDatabase) {
    return async (sql: string, params?: unknown[]) =>
        db.query(sql, params ?? [])
}

describe('Asynchronous dump jobs', () => {
    it('writes a multipart dump to R2 and resumes from checkpoints', async () => {
        const db = new FakeSqliteDatabase()
        db.exec(`
            CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
            INSERT INTO users (name) VALUES ('Alice'), ('Bob'), ('Cara');
        `)

        const storage = new MemoryStorage()
        const bucket = new MemoryBucket()
        const query = sqliteQuery(db)

        const job = await startDumpJob({
            storage,
            bucket,
            query,
            callbackUrl: 'https://example.com/callback',
        })

        expect(job.filename).toMatch(/^dump_\d{8}-\d{6}\.sql$/)
        expect(await storage.get(DUMP_ACTIVE_JOB_KEY)).toBe(job.id)

        const firstSlice = await processDumpJobSlice({
            storage,
            bucket,
            query,
            jobId: job.id,
            runtime: {
                sliceMs: 0,
                partSizeBytes: 32,
                sleep: async () => {},
            },
        })
        expect(firstSlice?.status).toBe('running')

        const fetchFn = vi.fn().mockResolvedValue(new Response('ok'))
        let current = firstSlice
        for (let i = 0; i < 20 && current?.status === 'running'; i++) {
            current = await processDumpJobSlice({
                storage,
                bucket,
                query,
                jobId: job.id,
                runtime: {
                    sliceMs: 1_000,
                    partSizeBytes: 32,
                    batchSize: 1,
                    sleep: async () => {},
                    fetchFn: fetchFn as unknown as typeof fetch,
                },
            })
        }

        expect(current?.status).toBe('complete')
        const stored = bucket.objects.get(job.filename)
        expect(stored).toBeDefined()
        const dumpText = new TextDecoder().decode(stored)
        const expected = await collectSqlDump(query, {
            sleep: async () => {},
        })
        expect(dumpText).toBe(expected)
        expect(fetchFn).toHaveBeenCalledTimes(1)
        const callbackBody = JSON.parse(
            (fetchFn.mock.calls[0][1] as RequestInit).body as string
        )
        expect(callbackBody.status).toBe('complete')
        expect(callbackBody.dumpId).toBe(job.id)
    })

    it('continues an active dump job from the alarm helper', async () => {
        const db = new FakeSqliteDatabase()
        db.exec(
            `CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t DEFAULT VALUES;`
        )
        const storage = new MemoryStorage()
        const bucket = new MemoryBucket()
        const query = sqliteQuery(db)

        await startDumpJob({ storage, bucket, query })
        const stillRunning = await continueActiveDumpJob({
            storage,
            bucket,
            query,
            runtime: { sliceMs: 5_000, sleep: async () => {} },
        })

        expect(stillRunning).toBe(false)
        expect(await storage.get(DUMP_ACTIVE_JOB_KEY)).toBeUndefined()
    })

    it('returns the active job instead of starting a second dump', async () => {
        const db = new FakeSqliteDatabase()
        db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY);`)
        const storage = new MemoryStorage()
        const bucket = new MemoryBucket()
        const query = sqliteQuery(db)

        const first = await startDumpJob({ storage, bucket, query })
        const second = await startDumpJob({ storage, bucket, query })
        expect(second.id).toBe(first.id)
    })

    it('exports CSV dump jobs', async () => {
        const db = new FakeSqliteDatabase()
        db.exec(`
            CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
            INSERT INTO users (name) VALUES ('Alice');
        `)
        const storage = new MemoryStorage()
        const bucket = new MemoryBucket()
        const query = sqliteQuery(db)

        const job = await startDumpJob({
            storage,
            bucket,
            query,
            format: 'csv',
            tableName: 'users',
        })
        const finished = await processDumpJobSlice({
            storage,
            bucket,
            query,
            jobId: job.id,
            runtime: { sliceMs: 5_000, sleep: async () => {} },
        })

        expect(finished?.status).toBe('complete')
        const csv = new TextDecoder().decode(bucket.objects.get(job.filename))
        expect(csv).toContain('id,name')
        expect(csv).toContain('1,Alice')
    })
})
