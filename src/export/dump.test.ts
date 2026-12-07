import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
    dumpDatabaseRoute,
    resumeDatabaseDump,
    createInMemoryCheckpointStore,
    formatDumpFilename,
    formatInsertStatement,
    formatSqlLiteral,
    type DumpR2Bucket,
} from './dump'
import { executeOperation } from '.'
import { createResponse } from '../utils'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

vi.mock('.', () => ({
    executeOperation: vi.fn(),
}))

vi.mock('../utils', () => ({
    createResponse: vi.fn(
        (data, message, status) =>
            new Response(JSON.stringify({ result: data, error: message }), {
                status,
                headers: { 'Content-Type': 'application/json' },
            })
    ),
}))

let mockDataSource: DataSource
let mockConfig: StarbaseDBConfiguration

beforeEach(() => {
    vi.clearAllMocks()

    mockDataSource = {
        source: 'external',
        external: { dialect: 'sqlite' },
        rpc: { executeQuery: vi.fn() },
    } as any

    mockConfig = {
        outerbaseApiKey: 'test-api-key',
        role: 'admin',
        features: { allowlist: true, rls: true, rest: true },
    }
})

describe('Database Dump Module', () => {
    it('should return a database dump when tables exist', async () => {
        vi.mocked(executeOperation)
            .mockResolvedValueOnce([{ name: 'users' }, { name: 'orders' }])
            .mockResolvedValueOnce([
                { sql: 'CREATE TABLE users (id INTEGER, name TEXT);' },
            ])
            .mockResolvedValueOnce([
                { id: 1, name: 'Alice' },
                { id: 2, name: 'Bob' },
            ])
            .mockResolvedValueOnce([
                { sql: 'CREATE TABLE orders (id INTEGER, total REAL);' },
            ])
            .mockResolvedValueOnce([
                { id: 1, total: 99.99 },
                { id: 2, total: 49.5 },
            ])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

        expect(response).toBeInstanceOf(Response)
        expect(response.headers.get('Content-Type')).toBe(
            'application/x-sqlite3'
        )
        expect(response.headers.get('Content-Disposition')).toBe(
            'attachment; filename="database_dump.sql"'
        )

        const dumpText = await response.text()
        expect(dumpText).toContain(
            'CREATE TABLE users (id INTEGER, name TEXT);'
        )
        expect(dumpText).toContain("INSERT INTO users VALUES (1, 'Alice');")
        expect(dumpText).toContain("INSERT INTO users VALUES (2, 'Bob');")
        expect(dumpText).toContain(
            'CREATE TABLE orders (id INTEGER, total REAL);'
        )
        expect(dumpText).toContain('INSERT INTO orders VALUES (1, 99.99);')
        expect(dumpText).toContain('INSERT INTO orders VALUES (2, 49.5);')
    })

    it('should handle empty databases (no tables)', async () => {
        vi.mocked(executeOperation).mockResolvedValueOnce([])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

        expect(response).toBeInstanceOf(Response)
        expect(response.headers.get('Content-Type')).toBe(
            'application/x-sqlite3'
        )
        const dumpText = await response.text()
        expect(dumpText).toBe('SQLite format 3\0')
    })

    it('should handle databases with tables but no data', async () => {
        vi.mocked(executeOperation)
            .mockResolvedValueOnce([{ name: 'users' }])
            .mockResolvedValueOnce([
                { sql: 'CREATE TABLE users (id INTEGER, name TEXT);' },
            ])
            .mockResolvedValueOnce([])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

        expect(response).toBeInstanceOf(Response)
        const dumpText = await response.text()
        expect(dumpText).toContain(
            'CREATE TABLE users (id INTEGER, name TEXT);'
        )
        expect(dumpText).not.toContain('INSERT INTO users VALUES')
    })

    it('should escape single quotes properly in string values', async () => {
        vi.mocked(executeOperation)
            .mockResolvedValueOnce([{ name: 'users' }])
            .mockResolvedValueOnce([
                { sql: 'CREATE TABLE users (id INTEGER, bio TEXT);' },
            ])
            .mockResolvedValueOnce([{ id: 1, bio: "Alice's adventure" }])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

        expect(response).toBeInstanceOf(Response)
        const dumpText = await response.text()
        expect(dumpText).toContain(
            "INSERT INTO users VALUES (1, 'Alice''s adventure');"
        )
    })

    it('should return a 500 response when an error occurs', async () => {
        const consoleErrorMock = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {})
        vi.mocked(executeOperation).mockRejectedValue(
            new Error('Database Error')
        )

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

        expect(response.status).toBe(500)
        const jsonResponse: { error: string } = await response.json()
        expect(jsonResponse.error).toBe('Failed to create database dump')
        consoleErrorMock.mockRestore()
    })

    it('should paginate large tables incrementally across multiple batches', async () => {
        vi.mocked(executeOperation)
            .mockResolvedValueOnce([{ name: 'events' }])
            .mockResolvedValueOnce([
                { sql: 'CREATE TABLE events (id INTEGER, kind TEXT);' },
            ])
            .mockResolvedValueOnce([
                { id: 1, kind: 'a' },
                { id: 2, kind: 'b' },
            ])
            .mockResolvedValueOnce([
                { id: 3, kind: 'c' },
                { id: 4, kind: 'd' },
            ])
            .mockResolvedValueOnce([{ id: 5, kind: 'e' }])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig, {
            batchSize: 2,
            breathingPauseMs: 0,
        })

        const dumpText = await response.text()
        expect(dumpText).toContain("INSERT INTO events VALUES (1, 'a');")
        expect(dumpText).toContain("INSERT INTO events VALUES (5, 'e');")

        const calls = vi.mocked(executeOperation).mock.calls
        expect(calls[2][0][0].sql).toBe('SELECT * FROM events LIMIT 2;')
        expect(calls[3][0][0].sql).toBe(
            'SELECT * FROM events LIMIT 2 OFFSET 2;'
        )
        expect(calls[4][0][0].sql).toBe(
            'SELECT * FROM events LIMIT 2 OFFSET 4;'
        )
    })

    it('should pause for breathing intervals when slice budget elapses', async () => {
        let clock = 1000
        const sleepCalls: number[] = []
        vi.mocked(executeOperation)
            .mockResolvedValueOnce([{ name: 'items' }])
            .mockResolvedValueOnce([
                { sql: 'CREATE TABLE items (id INTEGER);' },
            ])
            .mockImplementationOnce(async () => {
                clock += 6000
                return [{ id: 1 }, { id: 2 }]
            })
            .mockResolvedValueOnce([{ id: 3 }])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig, {
            batchSize: 2,
            breathingSliceMs: 5000,
            breathingPauseMs: 250,
            syncBudgetMs: 60000,
            nowFn: () => clock,
            sleepFn: async (ms: number) => {
                sleepCalls.push(ms)
                clock += ms
            },
        })

        const dumpText = await response.text()
        expect(dumpText).toContain('INSERT INTO items VALUES (3);')
        expect(sleepCalls).toEqual([250])
    })

    it('should stream multipart dump to R2 and notify callback when completed', async () => {
        const uploadedParts: { partNumber: number; text: string }[] = []
        let completed = false
        const callbacks: { url: string; body: any }[] = []

        const mockBucket: DumpR2Bucket = {
            async put() {
                throw new Error('put should not be used when multipart exists')
            },
            async createMultipartUpload(key: string) {
                return {
                    uploadId: `up-${key}`,
                    async uploadPart(partNumber: number, value: Uint8Array | string) {
                        const text =
                            typeof value === 'string'
                                ? value
                                : new TextDecoder().decode(value)
                        uploadedParts.push({ partNumber, text })
                        return { partNumber, etag: `etag-${partNumber}` }
                    },
                    async complete(parts) {
                        completed = parts.length === uploadedParts.length
                    },
                    async abort() {},
                }
            },
        }

        vi.mocked(executeOperation)
            .mockResolvedValueOnce([{ name: 'logs' }])
            .mockResolvedValueOnce([
                { sql: 'CREATE TABLE logs (id INTEGER, msg TEXT);' },
            ])
            .mockResolvedValueOnce([
                { id: 1, msg: 'alpha-record-001' },
                { id: 2, msg: 'beta-record-002' },
            ])
            .mockResolvedValueOnce([{ id: 3, msg: 'gamma-record-003' }])

        const store = createInMemoryCheckpointStore()
        const fixedTime = Date.UTC(2024, 0, 1, 17, 0, 0)
        const response = await dumpDatabaseRoute(mockDataSource, mockConfig, {
            mode: 'r2',
            batchSize: 2,
            r2Bucket: mockBucket,
            r2PartSizeBytes: 64,
            checkpointStore: store,
            jobId: 'job-r2-1',
            callbackUrl: 'https://example.com/webhooks/dump-done',
            nowFn: () => fixedTime,
            sleepFn: async () => {},
            fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
                callbacks.push({
                    url: String(url),
                    body: JSON.parse(String(init?.body || '{}')),
                })
                return new Response('ok', { status: 200 })
            }) as typeof fetch,
        })

        expect(response.status).toBe(200)
        const json = (await response.json()) as { result: any }
        expect(json.result.status).toBe('completed')
        expect(json.result.key).toBe('dump_20240101-170000.sql')
        expect(completed).toBe(true)
        expect(uploadedParts.length).toBeGreaterThan(1)

        const fullSql = uploadedParts.map((p) => p.text).join('')
        expect(fullSql).toContain('CREATE TABLE logs (id INTEGER, msg TEXT);')
        expect(fullSql).toContain("INSERT INTO logs VALUES (1, 'alpha-record-001');")
        expect(fullSql).toContain("INSERT INTO logs VALUES (3, 'gamma-record-003');")

        expect(callbacks.length).toBe(1)
        expect(callbacks[0].url).toBe('https://example.com/webhooks/dump-done')
        expect(callbacks[0].body.key).toBe('dump_20240101-170000.sql')
        expect(callbacks[0].body.status).toBe('completed')
    })

    it('should checkpoint at syncBudgetMs, schedule DO alarm, and resume cleanly to completion', async () => {
        const uploadedParts: { partNumber: number; text: string }[] = []
        const alarms: number[] = []
        let clock = Date.UTC(2024, 0, 1, 17, 0, 0)

        const mockBucket: DumpR2Bucket = {
            async put() {},
            async createMultipartUpload() {
                return {
                    uploadId: 'up-resume',
                    async uploadPart(partNumber: number, value: Uint8Array | string) {
                        const text =
                            typeof value === 'string'
                                ? value
                                : new TextDecoder().decode(value)
                        uploadedParts.push({ partNumber, text })
                        return { partNumber, etag: `etag-${partNumber}` }
                    },
                    async complete() {},
                    async abort() {},
                }
            },
        }

        vi.mocked(executeOperation)
            .mockResolvedValueOnce([{ name: 'users' }])
            .mockResolvedValueOnce([
                { sql: 'CREATE TABLE users (id INTEGER, name TEXT);' },
            ])
            .mockImplementationOnce(async () => {
                clock += 26000
                return [
                    { id: 1, name: 'Alice' },
                    { id: 2, name: 'Bob' },
                ]
            })
            .mockResolvedValueOnce([{ id: 3, name: 'Carol' }])

        const store = createInMemoryCheckpointStore()
        const firstSlice = await dumpDatabaseRoute(mockDataSource, mockConfig, {
            mode: 'r2',
            batchSize: 2,
            syncBudgetMs: 25000,
            breathingPauseMs: 100,
            r2Bucket: mockBucket,
            r2PartSizeBytes: 32,
            checkpointStore: store,
            jobId: 'job-resume-1',
            nowFn: () => clock,
            sleepFn: async () => {},
            scheduleAlarmFn: async (whenMs: number) => {
                alarms.push(whenMs)
            },
        })

        expect(firstSlice.status).toBe(202)
        const firstJson = (await firstSlice.json()) as { result: any }
        expect(firstJson.result.status).toBe('in_progress')
        expect(firstJson.result.offset).toBe(2)
        expect(alarms.length).toBe(1)

        const resumed = await resumeDatabaseDump(
            'job-resume-1',
            mockDataSource,
            mockConfig,
            {
                batchSize: 2,
                syncBudgetMs: 25000,
                r2Bucket: mockBucket,
                r2PartSizeBytes: 32,
                checkpointStore: store,
                nowFn: () => clock,
                sleepFn: async () => {},
            }
        )

        expect(resumed.status).toBe(200)
        const resumedJson = (await resumed.json()) as { result: any }
        expect(resumedJson.result.status).toBe('completed')

        const fullSql = uploadedParts.map((p) => p.text).join('')
        expect(fullSql.match(/CREATE TABLE users/g)?.length).toBe(1)
        expect(fullSql).toContain("INSERT INTO users VALUES (1, 'Alice');")
        expect(fullSql).toContain("INSERT INTO users VALUES (2, 'Bob');")
        expect(fullSql).toContain("INSERT INTO users VALUES (3, 'Carol');")
    })

    it('should format filenames, NULLs, booleans, and binary values safely', () => {
        expect(
            formatDumpFilename(new Date(Date.UTC(2024, 0, 1, 17, 0, 0)))
        ).toBe('dump_20240101-170000.sql')
        expect(formatSqlLiteral(null)).toBe('NULL')
        expect(formatSqlLiteral(true)).toBe('1')
        expect(formatSqlLiteral(false)).toBe('0')
        expect(formatSqlLiteral(new Uint8Array([0xab, 0x0f]))).toBe("X'ab0f'")
        expect(
            formatInsertStatement('audit-log', {
                id: 1,
                note: null,
                raw: new Uint8Array([1, 255]),
            })
        ).toBe(`INSERT INTO "audit-log" VALUES (1, NULL, X'01ff');\n`)
    })
})
