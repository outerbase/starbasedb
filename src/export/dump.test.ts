import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
    dumpDatabaseRoute,
    downloadDumpJobRoute,
    getDumpJobStatusRoute,
} from './dump'
import { collectSqlDump } from './dump-engine'
import { collectStreamText } from './stream'
import { createSqliteTestContext } from './test-sqlite'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

describe('Database Dump Module', () => {
    let db: ReturnType<typeof createSqliteTestContext>['db']
    let dataSource: DataSource
    let config: StarbaseDBConfiguration

    beforeEach(() => {
        const context = createSqliteTestContext()
        db = context.db
        dataSource = context.dataSource
        config = context.config
    })

    it('streams a transactional SQL dump for populated tables', async () => {
        db.exec(`
            CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
            INSERT INTO users (name) VALUES ('Alice'), ('Bob');
            CREATE TABLE orders (id INTEGER PRIMARY KEY, total REAL);
            INSERT INTO orders (total) VALUES (99.99), (49.5);
        `)

        const response = await dumpDatabaseRoute(dataSource, config)
        expect(response.status).toBe(200)
        expect(response.headers.get('Content-Type')).toBe(
            'application/x-sqlite3'
        )
        expect(response.headers.get('Content-Disposition')).toBe(
            'attachment; filename="database_dump.sql"'
        )

        const dumpText = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(dumpText.startsWith('SQLite format 3\0')).toBe(true)
        expect(dumpText).toContain('BEGIN TRANSACTION;')
        expect(dumpText).toContain('CREATE TABLE users')
        expect(dumpText).toContain(
            `INSERT INTO "users" ("id", "name") VALUES (1, 'Alice');`
        )
        expect(dumpText).toContain(
            `INSERT INTO "orders" ("id", "total") VALUES (1, 99.99);`
        )
        expect(dumpText).toContain('COMMIT;')
    })

    it('handles empty databases', async () => {
        const response = await dumpDatabaseRoute(dataSource, config)
        const dumpText = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(dumpText.startsWith('SQLite format 3\0')).toBe(true)
        expect(dumpText).toContain('BEGIN TRANSACTION;')
        expect(dumpText).toContain('COMMIT;')
        expect(dumpText).not.toContain('INSERT INTO')
    })

    it('dumps tables with no rows', async () => {
        db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);`)
        const response = await dumpDatabaseRoute(dataSource, config)
        const dumpText = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(dumpText).toContain('CREATE TABLE users')
        expect(dumpText).not.toContain('INSERT INTO "users"')
    })

    it('escapes quotes and supports NULL and blob values', async () => {
        db.exec(`
            CREATE TABLE notes (id INTEGER PRIMARY KEY, bio TEXT, payload BLOB);
            INSERT INTO notes (bio, payload) VALUES ('Alice''s adventure', NULL);
            INSERT INTO notes (bio, payload) VALUES (NULL, x'0a0b');
        `)

        const response = await dumpDatabaseRoute(dataSource, config)
        const dumpText = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(dumpText).toContain(`'Alice''s adventure'`)
        expect(dumpText).toContain('NULL')
        expect(dumpText).toContain(`X'0a0b'`)
    })

    it('quotes table and column names that contain special characters', async () => {
        db.exec(`
            CREATE TABLE "order details" ("full name" TEXT, "select" INTEGER);
            INSERT INTO "order details" ("full name", "select") VALUES ('Ada', 1);
        `)

        const response = await dumpDatabaseRoute(dataSource, config)
        const dumpText = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(dumpText).toContain(
            `INSERT INTO "order details" ("full name", "select") VALUES ('Ada', 1);`
        )
    })

    it('reads tables in batches and breathes between batches', async () => {
        db.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT);`)
        const insert = db.prepare('INSERT INTO items (id, value) VALUES (?, ?)')
        for (let i = 0; i < 5; i++) {
            insert.run(i + 1, `row-${i}`)
        }

        const sleeps: number[] = []
        const query = async (sql: string, params?: unknown[]) =>
            db.query(sql, params ?? [])

        const dump = await collectSqlDump(query, {
            batchSize: 2,
            breathingIntervalMs: 7,
            sleep: async (ms) => {
                sleeps.push(ms)
            },
        })

        expect(dump.match(/INSERT INTO "items"/g)?.length).toBe(5)
        expect(sleeps.length).toBeGreaterThan(1)
        expect(sleeps).toContain(7)
    })

    it('starts an asynchronous dump when requested', async () => {
        const startDumpJob = vi.fn().mockResolvedValue({
            id: 'dump-1',
            status: 'queued',
            format: 'sql',
            filename: 'dump_20240101-170000.sql',
            objectKey: 'dump_20240101-170000.sql',
            createdAt: 1,
            updatedAt: 1,
            bytesWritten: 0,
            rowsWritten: 0,
            nextPartNumber: 1,
            pendingBytes: 0,
            pendingChunkCount: 0,
            uploadedPartCount: 0,
            uploadedPartChunkCount: 0,
        })
        const processDumpJob = vi.fn().mockResolvedValue(undefined)
        dataSource.rpc.startDumpJob = startDumpJob as any
        dataSource.rpc.processDumpJob = processDumpJob as any
        dataSource.executionContext = {
            waitUntil: vi.fn(),
        } as unknown as ExecutionContext

        const response = await dumpDatabaseRoute(
            dataSource,
            config,
            new Request('https://example.com/export/dump?async=true', {
                method: 'POST',
            }),
            { bucket: {} as any }
        )

        expect(response.status).toBe(202)
        const body = (await response.json()) as {
            result: { dumpId: string; filename: string }
        }
        expect(body.result.dumpId).toBe('dump-1')
        expect(body.result.filename).toBe('dump_20240101-170000.sql')
        expect(startDumpJob).toHaveBeenCalled()
    })

    it('returns a 500 response when an error occurs', async () => {
        const consoleErrorMock = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {})
        dataSource.rpc.executeQuery = vi
            .fn()
            .mockRejectedValue(new Error('Database Error')) as any

        const response = await dumpDatabaseRoute(dataSource, config)
        expect(response.status).toBe(500)
        const jsonResponse: { error: string } = await response.json()
        expect(jsonResponse.error).toBe('Failed to create database dump')
        consoleErrorMock.mockRestore()
    })

    it('returns dump job status', async () => {
        dataSource.rpc.getDumpJob = vi.fn().mockResolvedValue({
            id: 'dump-1',
            status: 'complete',
            format: 'sql',
            filename: 'dump_20240101-170000.sql',
            objectKey: 'dump_20240101-170000.sql',
            createdAt: 1,
            updatedAt: 2,
            bytesWritten: 12,
            rowsWritten: 0,
            nextPartNumber: 2,
            pendingBytes: 0,
            pendingChunkCount: 0,
            uploadedPartCount: 1,
            uploadedPartChunkCount: 1,
        }) as any

        const response = await getDumpJobStatusRoute('dump-1', dataSource)
        expect(response.status).toBe(200)
        const body = (await response.json()) as {
            result: { status: string; downloadPath: string }
        }
        expect(body.result.status).toBe('complete')
        expect(body.result.downloadPath).toBe('/export/dump/dump-1/download')
    })

    it('downloads a completed dump from R2', async () => {
        dataSource.rpc.getDumpJob = vi.fn().mockResolvedValue({
            id: 'dump-1',
            status: 'complete',
            format: 'sql',
            filename: 'dump_20240101-170000.sql',
            objectKey: 'dump_20240101-170000.sql',
            createdAt: 1,
            updatedAt: 2,
            bytesWritten: 12,
            rowsWritten: 0,
            nextPartNumber: 2,
            pendingBytes: 0,
            pendingChunkCount: 0,
            uploadedPartCount: 1,
            uploadedPartChunkCount: 1,
        }) as any

        const bucket = {
            get: vi.fn().mockResolvedValue({
                body: new Response('COMMIT;').body,
            }),
        }

        const response = await downloadDumpJobRoute(
            'dump-1',
            dataSource,
            bucket as any
        )
        expect(response.status).toBe(200)
        expect(response.headers.get('Content-Disposition')).toBe(
            'attachment; filename="dump_20240101-170000.sql"'
        )
        expect(await response.text()).toBe('COMMIT;')
    })

    it('dumps WITHOUT ROWID tables using offset pagination', async () => {
        db.exec(`
            CREATE TABLE prefs (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
            INSERT INTO prefs (key, value) VALUES ('theme', 'dark');
        `)

        const response = await dumpDatabaseRoute(
            dataSource,
            config,
            undefined,
            {
                batchSize: 1,
                sleep: async () => {},
            }
        )
        const dumpText = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(dumpText).toContain(
            `INSERT INTO "prefs" ("key", "value") VALUES ('theme', 'dark');`
        )
    })
})
