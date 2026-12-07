import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
    executeOperation,
    checkTableExists,
    getTableData,
    createExportResponse,
    createStreamingExportResponse,
    normalizeExportOptions,
    parseExportOptionsFromUrl,
    escapeSqlIdentifier,
    streamTableBatches,
    DEFAULT_EXPORT_BATCH_SIZE,
    MAX_EXPORT_BATCH_SIZE,
    MAX_BREATHING_INTERVAL_MS,
} from './index'
import { executeTransaction } from '../operation'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

vi.mock('../operation', () => ({
    executeTransaction: vi.fn(),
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
        outerbaseApiKey: 'mock-api-key',
        role: 'admin',
        features: { allowlist: true, rls: true, rest: true },
    }
})

describe('Database Operations Module', () => {
    describe('executeOperation', () => {
        it('should return the first result when transaction succeeds', async () => {
            vi.mocked(executeTransaction).mockResolvedValue([
                [{ id: 1, name: 'Alice' }],
            ])

            const result = await executeOperation(
                [{ sql: 'SELECT * FROM users' }],
                mockDataSource,
                mockConfig
            )

            expect(executeTransaction).toHaveBeenCalledWith({
                queries: [{ sql: 'SELECT * FROM users' }],
                isRaw: false,
                dataSource: mockDataSource,
                config: mockConfig,
            })
            expect(result).toEqual([{ id: 1, name: 'Alice' }])
        })

        it('should return empty array if transaction returns an empty array', async () => {
            vi.mocked(executeTransaction).mockResolvedValue([])

            const result = await executeOperation(
                [{ sql: 'SELECT * FROM users' }],
                mockDataSource,
                mockConfig
            )

            expect(result).toEqual([])
        })
    })

    describe('checkTableExists', () => {
        it('should return true when table exists', async () => {
            vi.mocked(executeTransaction).mockResolvedValueOnce([
                { name: 'users' },
            ])

            const exists = await checkTableExists(
                'users',
                mockDataSource,
                mockConfig
            )

            expect(exists).toBe(true)
        })

        it('should return false when table does not exist', async () => {
            vi.mocked(executeTransaction).mockResolvedValueOnce([])

            const exists = await checkTableExists(
                'missing',
                mockDataSource,
                mockConfig
            )

            expect(exists).toBe(false)
        })
    })

    describe('getTableData', () => {
        it('should return table data if the table exists', async () => {
            vi.mocked(executeTransaction)
                .mockResolvedValueOnce([{ name: 'users' }])
                .mockResolvedValueOnce([
                    { id: 1, name: 'Alice' },
                    { id: 2, name: 'Bob' },
                ])

            const result = await getTableData(
                'users',
                mockDataSource,
                mockConfig
            )

            expect(result).toEqual([
                { id: 1, name: 'Alice' },
                { id: 2, name: 'Bob' },
            ])
        })

        it('should return null if table does not exist', async () => {
            vi.mocked(executeTransaction).mockResolvedValueOnce([])

            const result = await getTableData(
                'missing_table',
                mockDataSource,
                mockConfig
            )

            expect(result).toBeNull()
        })

        it('should throw an error when there is a database issue', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {})
            vi.mocked(executeTransaction).mockRejectedValue(
                new Error('Database Error')
            )

            await expect(
                getTableData('users', mockDataSource, mockConfig)
            ).rejects.toThrow('Database Error')
        })
    })

    describe('normalizeExportOptions and parseExportOptionsFromUrl', () => {
        it('should return safe defaults when options are omitted', () => {
            expect(normalizeExportOptions()).toEqual({
                batchSize: DEFAULT_EXPORT_BATCH_SIZE,
                breathingIntervalMs: 0,
                yieldEveryBatches: 1,
            })
        })

        it('should clamp out-of-range values safely', () => {
            expect(
                normalizeExportOptions({
                    batchSize: 999999,
                    breathingIntervalMs: -50,
                    yieldEveryBatches: 0,
                })
            ).toEqual({
                batchSize: MAX_EXPORT_BATCH_SIZE,
                breathingIntervalMs: 0,
                yieldEveryBatches: 1,
            })

            expect(
                normalizeExportOptions({
                    batchSize: 0,
                    breathingIntervalMs: 99999,
                    yieldEveryBatches: 500,
                })
            ).toEqual({
                batchSize: 1,
                breathingIntervalMs: MAX_BREATHING_INTERVAL_MS,
                yieldEveryBatches: 100,
            })
        })

        it('should parse valid numeric query params and ignore invalid ones', () => {
            const url = new URL(
                'https://example.com/export/dump?batchSize=250&breathingIntervalMs=15&yieldEveryBatches=3'
            )
            expect(parseExportOptionsFromUrl(url)).toEqual({
                batchSize: 250,
                breathingIntervalMs: 15,
                yieldEveryBatches: 3,
            })

            const badUrl = new URL(
                'https://example.com/export/dump?batchSize=abc&breathingIntervalMs='
            )
            expect(parseExportOptionsFromUrl(badUrl)).toEqual({})
        })

        it('should safely escape SQL identifiers containing quotes', () => {
            expect(escapeSqlIdentifier('users')).toBe('"users"')
            expect(escapeSqlIdentifier('my"table')).toBe('"my""table"')
        })
    })

    describe('streamTableBatches', () => {
        it('should paginate via rowid keyset cursor and strip internal rowid', async () => {
            vi.mocked(executeTransaction)
                .mockResolvedValueOnce([
                    [
                        { __starbase_export_rowid__: 1, id: 1, name: 'Alice' },
                        { __starbase_export_rowid__: 2, id: 2, name: 'Bob' },
                    ],
                ])
                .mockResolvedValueOnce([
                    [
                        {
                            __starbase_export_rowid__: 3,
                            id: 3,
                            name: 'Charlie',
                        },
                    ],
                ])

            const batches: any[][] = []
            for await (const batch of streamTableBatches(
                'users',
                mockDataSource,
                mockConfig,
                { batchSize: 2, breathingIntervalMs: 0 }
            )) {
                batches.push(batch)
            }

            expect(batches).toEqual([
                [
                    { id: 1, name: 'Alice' },
                    { id: 2, name: 'Bob' },
                ],
                [{ id: 3, name: 'Charlie' }],
            ])

            expect(executeTransaction).toHaveBeenCalledTimes(2)
            expect(executeTransaction).toHaveBeenNthCalledWith(
                1,
                expect.objectContaining({
                    queries: [
                        {
                            sql: 'SELECT rowid AS __starbase_export_rowid__, * FROM "users" ORDER BY rowid ASC LIMIT ?;',
                            params: [2],
                        },
                    ],
                })
            )
            expect(executeTransaction).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({
                    queries: [
                        {
                            sql: 'SELECT rowid AS __starbase_export_rowid__, * FROM "users" WHERE rowid > ? ORDER BY rowid ASC LIMIT ?;',
                            params: [2, 2],
                        },
                    ],
                })
            )
        })

        it('should use LIMIT/OFFSET immediately for WITHOUT ROWID tables when schema is provided', async () => {
            vi.mocked(executeTransaction)
                .mockResolvedValueOnce([
                    [
                        { k: 'a', v: '1' },
                        { k: 'b', v: '2' },
                    ],
                ])
                .mockResolvedValueOnce([[{ k: 'c', v: '3' }]])

            const batches: any[][] = []
            for await (const batch of streamTableBatches(
                'kv',
                mockDataSource,
                mockConfig,
                { batchSize: 2, breathingIntervalMs: 0 },
                'CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID'
            )) {
                batches.push(batch)
            }

            expect(batches).toEqual([
                [
                    { k: 'a', v: '1' },
                    { k: 'b', v: '2' },
                ],
                [{ k: 'c', v: '3' }],
            ])
            expect(executeTransaction).toHaveBeenNthCalledWith(
                1,
                expect.objectContaining({
                    queries: [
                        {
                            sql: 'SELECT * FROM "kv" LIMIT ? OFFSET ?;',
                            params: [2, 0],
                        },
                    ],
                })
            )
            expect(executeTransaction).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({
                    queries: [
                        {
                            sql: 'SELECT * FROM "kv" LIMIT ? OFFSET ?;',
                            params: [2, 2],
                        },
                    ],
                })
            )
        })

        it('should fall back to LIMIT/OFFSET when rowid query throws no such column: rowid', async () => {
            vi.mocked(executeTransaction)
                .mockRejectedValueOnce(new Error('no such column: rowid'))
                .mockResolvedValueOnce([[{ k: 'only', v: 'row' }]])

            const batches: any[][] = []
            for await (const batch of streamTableBatches(
                'kv',
                mockDataSource,
                mockConfig,
                { batchSize: 10, breathingIntervalMs: 0 }
            )) {
                batches.push(batch)
            }

            expect(batches).toEqual([[{ k: 'only', v: 'row' }]])
            expect(executeTransaction).toHaveBeenCalledTimes(2)
        })
    })

    describe('createStreamingExportResponse', () => {
        it('should set streaming headers and sanitize filename', async () => {
            const encoder = new TextEncoder()
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(encoder.encode('chunk-1'))
                    controller.close()
                },
            })

            const response = createStreamingExportResponse(
                stream,
                'users"export\n.csv',
                'text/csv'
            )

            expect(response.headers.get('Content-Type')).toBe('text/csv')
            expect(response.headers.get('Content-Disposition')).toBe(
                'attachment; filename="users_export_.csv"'
            )
            expect(response.headers.get('Cache-Control')).toBe('no-store')
            expect(await response.text()).toBe('chunk-1')
        })
    })

    describe('createExportResponse', () => {
        it('should create a valid response for a CSV file', () => {
            const response = createExportResponse(
                'id,name\n1,Alice\n2,Bob',
                'users.csv',
                'text/csv'
            )

            expect(response.headers.get('Content-Type')).toBe('text/csv')
            expect(response.headers.get('Content-Disposition')).toBe(
                'attachment; filename="users.csv"'
            )
        })

        it('should create a valid response for a JSON file', () => {
            const jsonData = JSON.stringify([
                { id: 1, name: 'Alice' },
                { id: 2, name: 'Bob' },
            ])
            const response = createExportResponse(
                jsonData,
                'users.json',
                'application/json'
            )

            expect(response.headers.get('Content-Type')).toBe(
                'application/json'
            )
            expect(response.headers.get('Content-Disposition')).toBe(
                'attachment; filename="users.json"'
            )
        })

        it('should create a valid response for a text file', () => {
            const response = createExportResponse(
                'Simple Text',
                'notes.txt',
                'text/plain'
            )

            expect(response.headers.get('Content-Type')).toBe('text/plain')
            expect(response.headers.get('Content-Disposition')).toBe(
                'attachment; filename="notes.txt"'
            )
        })
    })
})
