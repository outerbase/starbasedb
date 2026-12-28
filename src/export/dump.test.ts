import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
    dumpDatabaseRoute,
    dumpDatabaseStatusRoute,
    dumpDatabaseToR2,
    startChunkedR2Dump,
    runDumpJobSlice,
    formatSqlValue,
    R2BucketLike,
    R2MultipartByteQueue,
} from './dump'
import { executeOperation } from './index'
import { parseSqlStatements } from '../import/dump'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

vi.mock('./index', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./index')>()
    return {
        ...actual,
        executeOperation: vi.fn(),
    }
})

let mockDataSource: DataSource
let mockConfig: StarbaseDBConfiguration

beforeEach(() => {
    vi.resetAllMocks()
    mockDataSource = {
        source: 'internal',
        rpc: { executeQuery: vi.fn(), setAlarm: vi.fn() },
    } as any
    mockConfig = {
        outerbaseApiKey: 'mock-api-key',
        role: 'admin',
        features: { allowlist: true, rls: true, rest: true },
    }
})

describe('Database Dump Module (Streaming & R2 Multipart)', () => {
    it('streams a valid SQL dump with quoted identifiers and filters internal tables', async () => {
        vi.mocked(executeOperation)
            .mockResolvedValueOnce([
                { name: 'users.table' },
                { name: 'sqlite_sequence' },
                { name: '_cf_KV' },
                { name: 'tmp_dump_jobs' },
            ])
            .mockResolvedValueOnce([
                { sql: 'CREATE TABLE "users.table" (id INT, name TEXT)' },
            ])
            .mockResolvedValueOnce([
                { id: 1, name: 'Alice' },
                { id: 2, name: "O'Brien" },
            ])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)
        expect(response.status).toBe(200)
        expect(response.headers.get('Content-Type')).toBe(
            'application/x-sqlite3'
        )

        const text = await response.text()
        expect(text).toContain(
            'CREATE TABLE "users.table" (id INT, name TEXT);'
        )
        expect(text).toContain(
            'INSERT INTO "users.table" VALUES (1, \'Alice\');'
        )
        expect(text).toContain(
            "INSERT INTO \"users.table\" VALUES (2, 'O''Brien');"
        )
        expect(text).not.toContain('sqlite_sequence')
        expect(text).not.toContain('_cf_KV')
        expect(text).not.toContain('tmp_dump_jobs')
    })

    it('paginates large tables with LIMIT/OFFSET and triggers breathing pauses', async () => {
        let now = 0
        const clock = () => {
            now += 60
            return now
        }
        const sleep = vi.fn().mockResolvedValue(undefined)

        vi.mocked(executeOperation)
            .mockResolvedValueOnce([{ name: 'order' }])
            .mockResolvedValueOnce([{ sql: 'CREATE TABLE "order" (id INT)' }])
            .mockResolvedValueOnce([{ id: 1 }, { id: 2 }])
            .mockResolvedValueOnce([{ id: 3 }, { id: 4 }])
            .mockResolvedValueOnce([{ id: 5 }])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig, {
            chunkSize: 2,
            breathingIntervalMs: 50,
            breathingPauseMs: 5,
            clock,
            sleep,
        })

        const sql = await response.text()
        expect(sql).toContain('INSERT INTO "order" VALUES (1);')
        expect(sql).toContain('INSERT INTO "order" VALUES (5);')
        expect(sleep).toHaveBeenCalledWith(5)

        const calls = vi.mocked(executeOperation).mock.calls
        expect(calls[2][0][0]).toEqual({
            sql: 'SELECT * FROM "order" LIMIT ? OFFSET ?;',
            params: [2, 0],
        })
        expect(calls[3][0][0]).toEqual({
            sql: 'SELECT * FROM "order" LIMIT ? OFFSET ?;',
            params: [2, 2],
        })
        expect(calls[4][0][0]).toEqual({
            sql: 'SELECT * FROM "order" LIMIT ? OFFSET ?;',
            params: [2, 4],
        })
    })

    it('enforces exact equal byte sizes on all non-trailing R2 multipart parts (>= 3 parts)', async () => {
        const partSizeBytes = 128
        const partByteLengths: number[] = []
        const receivedChunks: Uint8Array[] = []
        const complete = vi.fn().mockResolvedValue({ ok: true })
        const abort = vi.fn().mockResolvedValue(undefined)
        const uploadPart = vi.fn(async (partNumber: number, value: any) => {
            const bytes =
                value instanceof Uint8Array
                    ? value
                    : new TextEncoder().encode(String(value))
            partByteLengths.push(bytes.byteLength)
            receivedChunks.push(new Uint8Array(bytes))
            return { partNumber, etag: `etag-${partNumber}` }
        })

        const mockR2: R2BucketLike = {
            createMultipartUpload: vi.fn().mockResolvedValue({
                key: 'backups/dump.sql',
                uploadId: 'upload-1',
                uploadPart,
                complete,
                abort,
            }),
        }

        const rows = Array.from({ length: 12 }, (_, i) => ({
            id: i + 1,
            payload: `row-payload-${i}-`.repeat(2),
        }))

        vi.mocked(executeOperation)
            .mockResolvedValueOnce([{ name: 'logs' }])
            .mockResolvedValueOnce([
                { sql: 'CREATE TABLE "logs" (id INT, payload TEXT)' },
            ])
            .mockResolvedValueOnce(rows)

        const result = await dumpDatabaseToR2(
            mockDataSource,
            mockConfig,
            mockR2,
            {
                chunkSize: 50,
                partSizeBytes,
                keyPrefix: 'backups',
            }
        )

        expect(result.parts).toBeGreaterThanOrEqual(3)
        expect(partByteLengths[0]).toBe(partSizeBytes)
        expect(partByteLengths[1]).toBe(partSizeBytes)
        for (let i = 0; i < partByteLengths.length - 1; i++) {
            expect(partByteLengths[i]).toBe(partSizeBytes)
        }
        expect(partByteLengths[partByteLengths.length - 1]).toBeLessThanOrEqual(
            partSizeBytes
        )
        expect(complete).toHaveBeenCalledTimes(1)
        expect(abort).not.toHaveBeenCalled()

        // Verify concatenated bytes decode cleanly back to full SQL
        const totalLen = receivedChunks.reduce((s, c) => s + c.byteLength, 0)
        const merged = new Uint8Array(totalLen)
        let off = 0
        for (const c of receivedChunks) {
            merged.set(c, off)
            off += c.byteLength
        }
        const decoded = new TextDecoder().decode(merged)
        expect(decoded).toContain('CREATE TABLE "logs"')
        expect(decoded).toContain('INSERT INTO "logs" VALUES (12,')
    })

    it('checkpoints and resumes >30s R2 multipart dump across alarm ticks with exact part sizes', async () => {
        const partSizeBytes = 100
        const uploadedLengths: number[] = []
        const complete = vi.fn().mockResolvedValue({ ok: true })
        const abort = vi.fn().mockResolvedValue(undefined)
        const uploadPart = vi.fn(async (partNumber: number, value: any) => {
            const bytes = value as Uint8Array
            uploadedLengths.push(bytes.byteLength)
            return { partNumber, etag: `etag-${partNumber}` }
        })

        const multipartObj = {
            key: 'dump_test.sql',
            uploadId: 'u-resume-1',
            uploadPart,
            complete,
            abort,
        }
        const mockR2: R2BucketLike = {
            createMultipartUpload: vi.fn().mockResolvedValue(multipartObj),
            resumeMultipartUpload: vi.fn().mockReturnValue(multipartObj),
        }

        // In-memory job row store to simulate tmp_dump_jobs across two slices
        let storedJob: any = null
        const tableRows = [
            { id: 1, body: 'first-row-long-value-0000000001' },
            { id: 2, body: 'second-row-long-value-000000002' },
            { id: 3, body: 'third-row-long-value-0000000003' },
            { id: 4, body: 'fourth-row-long-value-000000004' },
        ]

        vi.mocked(executeOperation).mockImplementation(async (queries) => {
            const q = queries[0]
            const sql = q.sql.trim()
            const params = q.params || []
            if (sql.startsWith('CREATE TABLE IF NOT EXISTS tmp_dump_jobs')) {
                return []
            }
            if (
                sql.includes(
                    "FROM sqlite_master WHERE type='table' AND name NOT LIKE"
                )
            ) {
                return [{ name: 'events' }]
            }
            if (
                sql.includes(
                    "SELECT sql FROM sqlite_master WHERE type='table' AND name=?"
                )
            ) {
                return [{ sql: 'CREATE TABLE "events" (id INT, body TEXT)' }]
            }
            if (sql.startsWith('INSERT INTO tmp_dump_jobs')) {
                storedJob = {
                    job_id: params[0],
                    status: 'in_progress',
                    r2_key: params[1],
                    upload_id: params[2],
                    tables_json: params[3],
                    table_index: 0,
                    row_offset: 0,
                    rows_exported: 0,
                    schema_written: 0,
                    part_number: 1,
                    uploaded_parts_json: '[]',
                    residual_base64: '',
                    part_size_bytes: params[4],
                    chunk_size: params[5],
                    callback_url: params[6],
                    error: null,
                }
                return []
            }
            if (sql.startsWith('SELECT * FROM tmp_dump_jobs')) {
                return storedJob ? [storedJob] : []
            }
            if (sql.startsWith('SELECT * FROM "events" LIMIT ? OFFSET ?')) {
                const [limit, offset] = params
                return tableRows.slice(offset, offset + limit)
            }
            if (sql.includes("SET status = 'in_progress'")) {
                storedJob = {
                    ...storedJob,
                    status: 'in_progress',
                    table_index: params[0],
                    row_offset: params[1],
                    rows_exported: params[2],
                    schema_written: params[3],
                    part_number: params[4],
                    uploaded_parts_json: params[5],
                    residual_base64: params[6],
                }
                return []
            }
            if (sql.includes("SET status = 'completed'")) {
                storedJob = {
                    ...storedJob,
                    status: 'completed',
                    table_index: params[0],
                    row_offset: 0,
                    rows_exported: params[1],
                    schema_written: 0,
                    part_number: params[2],
                    uploaded_parts_json: params[3],
                    residual_base64: '',
                    error: null,
                }
                return []
            }
            return []
        })

        // Slice 1: clock jumps past maxRunMs after first batch -> yields & schedules DO alarm
        let t1 = 0
        const fetchFn = vi
            .fn()
            .mockResolvedValue(new Response('ok', { status: 200 }))
        const status1 = await startChunkedR2Dump(mockDataSource, mockConfig, {
            r2Bucket: mockR2,
            chunkSize: 2,
            partSizeBytes,
            maxRunMs: 10,
            callbackUrl: 'https://hooks.example.com/done',
            fetchFn: fetchFn as any,
            clock: () => {
                t1 += 15
                return t1
            },
        })

        expect(status1.status).toBe('in_progress')
        expect(status1.progress.rowsExported).toBe(2)
        expect(mockDataSource.rpc.setAlarm).toHaveBeenCalledTimes(1)
        expect(complete).not.toHaveBeenCalled()

        // Slice 2 (simulating alarm() wakeup): finishes remaining rows & calls callback
        const status2 = await runDumpJobSlice(
            status1.jobId!,
            mockDataSource,
            mockConfig,
            mockR2,
            {
                maxRunMs: 60_000,
                fetchFn: fetchFn as any,
            }
        )

        expect(status2.status).toBe('completed')
        expect(status2.progress.rowsExported).toBe(4)
        expect(complete).toHaveBeenCalledTimes(1)
        expect(fetchFn).toHaveBeenCalledTimes(1)
        for (let i = 0; i < uploadedLengths.length - 1; i++) {
            expect(uploadedLengths[i]).toBe(partSizeBytes)
        }
        expect(uploadedLengths[uploadedLengths.length - 1]).toBeLessThanOrEqual(
            partSizeBytes
        )

        const statusResp = await dumpDatabaseStatusRoute(
            mockDataSource,
            mockConfig,
            status1.jobId
        )
        expect(statusResp.status).toBe(200)
        const statusBody = (await statusResp.json()) as any
        expect(statusBody.result.status).toBe('completed')
        expect(statusBody.result.progress.rowsExported).toBe(4)
    })

    it('aborts R2 multipart upload on mid-dump failure', async () => {
        const abort = vi.fn().mockResolvedValue(undefined)
        const mockR2: R2BucketLike = {
            createMultipartUpload: vi.fn().mockResolvedValue({
                key: 'dump.sql',
                uploadId: 'u-err',
                uploadPart: vi.fn().mockRejectedValue(new Error('R2 boom')),
                complete: vi.fn(),
                abort,
            }),
        }

        vi.mocked(executeOperation)
            .mockResolvedValueOnce([{ name: 'users' }])
            .mockResolvedValueOnce([{ sql: 'CREATE TABLE users (id INT)' }])
            .mockResolvedValueOnce([{ id: 1 }])

        await expect(
            dumpDatabaseToR2(mockDataSource, mockConfig, mockR2, {
                partSizeBytes: 10,
            })
        ).rejects.toThrow('R2 boom')
        expect(abort).toHaveBeenCalledTimes(1)
    })

    it('round-trips multi-line strings with semicolons and SQL comments losslessly through parseSqlStatements', async () => {
        const trickyText = "line1;\n-- not a comment\nline2 'quoted';\nline3"
        vi.mocked(executeOperation)
            .mockResolvedValueOnce([{ name: 'users.table' }])
            .mockResolvedValueOnce([
                { sql: 'CREATE TABLE "users.table" (id INT, note TEXT)' },
            ])
            .mockResolvedValueOnce([{ id: 1, note: trickyText }])

        const resp = await dumpDatabaseRoute(mockDataSource, mockConfig)
        const dumpedSql = await resp.text()
        const parsed = parseSqlStatements(dumpedSql)
        expect(parsed).toHaveLength(2)
        expect(parsed[0]).toBe(
            'CREATE TABLE "users.table" (id INT, note TEXT);'
        )
        expect(parsed[1]).toContain(
            "line1;\n-- not a comment\nline2 ''quoted'';\nline3"
        )
    })

    it('formats adversarial SQL values safely', () => {
        expect(formatSqlValue(null)).toBe('NULL')
        expect(formatSqlValue(undefined)).toBe('NULL')
        expect(formatSqlValue(Number.NaN)).toBe('NULL')
        expect(formatSqlValue(Number.POSITIVE_INFINITY)).toBe('NULL')
        expect(formatSqlValue(true)).toBe('1')
        expect(formatSqlValue(false)).toBe('0')
        expect(formatSqlValue(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))).toBe(
            "X'deadbeef'"
        )
        expect(formatSqlValue("it's 中文 🚀")).toBe("'it''s 中文 🚀'")
    })

    it('R2MultipartByteQueue handles exact multiple of partSizeBytes without extra empty part', async () => {
        const uploaded: number[] = []
        const mp: any = {
            uploadPart: vi.fn(async (n: number, b: Uint8Array) => {
                uploaded.push(b.byteLength)
                return { partNumber: n, etag: `e${n}` }
            }),
        }
        const q = new R2MultipartByteQueue(10)
        q.appendText('12345678901234567890')
        const parts = await q.flushFinal(mp)
        expect(parts).toHaveLength(2)
        expect(uploaded).toEqual([10, 10])
    })

    it('returns HTTP 500 if initial table listing throws', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.mocked(executeOperation).mockRejectedValueOnce(new Error('DB down'))
        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)
        expect(response.status).toBe(500)
    })
})
