import { describe, it, expect, vi, beforeEach } from 'vitest'
import { executeOperation, getTableData, createExportResponse } from './index'
import { executeTransaction, queryBatches } from '../operation'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

vi.mock('../operation', () => ({
    executeTransaction: vi.fn(),
    queryBatches: vi.fn(),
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

    describe('getTableData', () => {
        it('should return table data if the table exists', async () => {
            vi.mocked(executeTransaction).mockResolvedValueOnce([
                { name: 'users' },
            ])
            const rows = (async function* () {
                yield [{ id: 1, name: 'Alice' }]
            })()
            vi.mocked(queryBatches).mockReturnValueOnce(rows)

            const result = await getTableData(
                'users',
                mockDataSource,
                mockConfig
            )

            expect(result).toBe(rows)
            expect(queryBatches).toHaveBeenCalledWith(
                'SELECT * FROM "users";',
                mockDataSource,
                mockConfig
            )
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
            const consoleErrorMock = vi
                .spyOn(console, 'error')
                .mockImplementation(() => {})
            vi.mocked(executeTransaction).mockRejectedValue(
                new Error('Database Error')
            )

            await expect(
                getTableData('users', mockDataSource, mockConfig)
            ).rejects.toThrow('Database Error')
        })
    })

    describe('createExportResponse', () => {
        it('reads on demand and stops the producer when canceled', async () => {
            const next = vi.fn()
            const cleanup = vi.fn()
            async function* chunks() {
                try {
                    yield 'first'
                    next()
                    yield 'second'
                } finally {
                    cleanup()
                }
            }
            const response = createExportResponse(
                chunks(),
                'users.csv',
                'text/csv'
            )
            const reader = response.body!.getReader()
            expect(new TextDecoder().decode((await reader.read()).value)).toBe(
                'first'
            )
            await reader.cancel()
            expect(next).not.toHaveBeenCalled()
            expect(cleanup).toHaveBeenCalledOnce()
        })

        it('rejects the body instead of completing a truncated download', async () => {
            async function* chunks() {
                yield 'first'
                throw new Error('read failed')
            }
            const response = createExportResponse(
                chunks(),
                'users.csv',
                'text/csv'
            )
            await expect(response.text()).rejects.toThrow('read failed')
        })
    })
})
