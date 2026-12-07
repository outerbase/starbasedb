import { describe, it, expect, vi, beforeEach } from 'vitest'
import { dumpDatabaseRoute, formatSqlValue } from './dump'
import { executeTransaction } from '../operation'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

vi.mock('../operation', () => ({
    executeTransaction: vi.fn(),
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
    vi.mocked(executeTransaction).mockReset()

    mockDataSource = {
        source: 'external',
        external: { dialect: 'sqlite' },
        rpc: { executeQuery: vi.fn() },
    } as any

    mockConfig = {
        outerbaseApiKey: 'mock-api-key',
        role: 'admin',
        features: { allowlist: true, rls: true, rest: true },
    }
})

describe('Database Dump Module', () => {
    it('should stream a database dump across multiple tables', async () => {
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([
                [
                    {
                        name: 'users',
                        sql: 'CREATE TABLE users (id INTEGER, name TEXT)',
                    },
                    {
                        name: 'orders',
                        sql: 'CREATE TABLE orders (id INTEGER, total REAL)',
                    },
                ],
            ])
            .mockResolvedValueOnce([
                [
                    { __starbase_export_rowid__: 1, id: 1, name: 'Alice' },
                    { __starbase_export_rowid__: 2, id: 2, name: 'Bob' },
                ],
            ])
            .mockResolvedValueOnce([
                [
                    { __starbase_export_rowid__: 1, id: 1, total: 99.99 },
                    { __starbase_export_rowid__: 2, id: 2, total: 49.5 },
                ],
            ])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

        expect(response).toBeInstanceOf(Response)
        expect(response.body).toBeInstanceOf(ReadableStream)
        expect(response.headers.get('Content-Type')).toBe(
            'application/x-sqlite3'
        )
        expect(response.headers.get('Content-Disposition')).toBe(
            'attachment; filename="database_dump.sql"'
        )

        const dumpText = await response.text()
        expect(dumpText.startsWith('SQLite format 3\0')).toBe(true)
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

    it('should paginate large tables across multiple batches with breathing intervals', async () => {
        const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([
                [
                    {
                        name: 'events',
                        sql: 'CREATE TABLE events (id INTEGER, payload TEXT)',
                    },
                ],
            ])
            .mockResolvedValueOnce([
                [
                    { __starbase_export_rowid__: 1, id: 1, payload: 'a' },
                    { __starbase_export_rowid__: 2, id: 2, payload: 'b' },
                ],
            ])
            .mockResolvedValueOnce([
                [
                    { __starbase_export_rowid__: 3, id: 3, payload: 'c' },
                    { __starbase_export_rowid__: 4, id: 4, payload: 'd' },
                ],
            ])
            .mockResolvedValueOnce([
                [{ __starbase_export_rowid__: 5, id: 5, payload: 'e' }],
            ])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig, {
            batchSize: 2,
            breathingIntervalMs: 5,
            yieldEveryBatches: 1,
        })

        // Pull chunks incrementally via reader to verify true streaming
        const reader = response.body!.getReader()
        const decoder = new TextDecoder()
        let chunkCount = 0
        let output = ''

        while (true) {
            const { value, done } = await reader.read()
            if (done) break
            chunkCount += 1
            output += decoder.decode(value, { stream: true })
        }
        output += decoder.decode()

        expect(chunkCount).toBeGreaterThanOrEqual(4)
        expect(output).toContain("INSERT INTO events VALUES (1, 'a');")
        expect(output).toContain("INSERT INTO events VALUES (5, 'e');")
        // Verify breathing interval yield was triggered between full batches
        expect(setTimeoutSpy.mock.calls.some((call) => call[1] === 5)).toBe(
            true
        )

        setTimeoutSpy.mockRestore()
    })

    it('should stop fetching further batches when the consumer cancels the stream', async () => {
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([
                [
                    {
                        name: 'big_table',
                        sql: 'CREATE TABLE big_table (id INTEGER)',
                    },
                ],
            ])
            .mockResolvedValueOnce([
                [
                    { __starbase_export_rowid__: 1, id: 1 },
                    { __starbase_export_rowid__: 2, id: 2 },
                ],
            ])
            .mockResolvedValueOnce([
                [
                    { __starbase_export_rowid__: 3, id: 3 },
                    { __starbase_export_rowid__: 4, id: 4 },
                ],
            ])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig, {
            batchSize: 2,
        })

        const reader = response.body!.getReader()
        // Read header chunk only and cancel immediately
        const first = await reader.read()
        expect(first.done).toBe(false)
        await reader.cancel()

        // Should not have drained all table batches after cancellation
        expect(vi.mocked(executeTransaction).mock.calls.length).toBeLessThan(3)
    })

    it('should handle empty databases (no tables)', async () => {
        vi.mocked(executeTransaction).mockResolvedValueOnce([[]])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

        expect(response).toBeInstanceOf(Response)
        expect(response.headers.get('Content-Type')).toBe(
            'application/x-sqlite3'
        )
        const dumpText = await response.text()
        expect(dumpText).toBe('SQLite format 3\0')
    })

    it('should handle databases with tables but no data', async () => {
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([
                [
                    {
                        name: 'users',
                        sql: 'CREATE TABLE users (id INTEGER, name TEXT);',
                    },
                ],
            ])
            .mockResolvedValueOnce([[]])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

        expect(response).toBeInstanceOf(Response)
        const dumpText = await response.text()
        expect(dumpText).toContain(
            'CREATE TABLE users (id INTEGER, name TEXT);'
        )
        expect(dumpText).not.toContain('INSERT INTO users VALUES')
    })

    it('should escape single quotes, NULLs, booleans, and binary blobs properly', async () => {
        expect(formatSqlValue(null)).toBe('NULL')
        expect(formatSqlValue(undefined)).toBe('NULL')
        expect(formatSqlValue(true)).toBe('1')
        expect(formatSqlValue(false)).toBe('0')
        expect(formatSqlValue(Number.NaN)).toBe('NULL')
        expect(formatSqlValue(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))).toBe(
            "X'deadbeef'"
        )

        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([
                [
                    {
                        name: 'users',
                        sql: 'CREATE TABLE users (id INTEGER, bio TEXT, active INTEGER);',
                    },
                ],
            ])
            .mockResolvedValueOnce([
                [
                    {
                        __starbase_export_rowid__: 1,
                        id: 1,
                        bio: "Alice's adventure",
                        active: null,
                    },
                ],
            ])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

        const dumpText = await response.text()
        expect(dumpText).toContain(
            "INSERT INTO users VALUES (1, 'Alice''s adventure', NULL);"
        )
    })

    it('should skip internal sqlite_* tables', async () => {
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([
                [
                    {
                        name: 'sqlite_sequence',
                        sql: 'CREATE TABLE sqlite_sequence(name,seq)',
                    },
                    {
                        name: 'users',
                        sql: 'CREATE TABLE users (id INTEGER)',
                    },
                ],
            ])
            .mockResolvedValueOnce([[{ __starbase_export_rowid__: 1, id: 1 }]])

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)
        const dumpText = await response.text()

        expect(dumpText).not.toContain('sqlite_sequence')
        expect(dumpText).toContain('INSERT INTO users VALUES (1);')
    })

    it('should return a 500 response when an initial error occurs', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.mocked(executeTransaction).mockRejectedValueOnce(
            new Error('Database Error')
        )

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

        expect(response.status).toBe(500)
        const jsonResponse: { error: string } = await response.json()
        expect(jsonResponse.error).toBe('Failed to create database dump')
    })

    it('should propagate mid-stream errors to the stream consumer', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([
                [
                    {
                        name: 'users',
                        sql: 'CREATE TABLE users (id INTEGER)',
                    },
                ],
            ])
            .mockRejectedValueOnce(new Error('Mid-stream failure'))

        const response = await dumpDatabaseRoute(mockDataSource, mockConfig)
        await expect(response.text()).rejects.toThrow('Mid-stream failure')
    })
})
