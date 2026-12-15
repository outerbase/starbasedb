import { describe, it, expect, vi, beforeEach } from 'vitest'
import { isQueryAllowed } from './index'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

let mockDataSource: DataSource
let mockConfig: StarbaseDBConfiguration
let executeQuery: ReturnType<typeof vi.fn>

beforeEach(() => {
    vi.clearAllMocks()

    executeQuery = vi.fn().mockResolvedValue([])

    mockDataSource = {
        source: 'external',
        external: { dialect: 'sqlite' },
        rpc: { executeQuery },
    } as any

    mockConfig = {
        outerbaseApiKey: 'mock-api-key',
        role: 'user',
        features: { allowlist: true, rls: true, rest: true },
    }
})

function allowlist(...statements: string[]) {
    executeQuery.mockImplementation((query: any) => {
        if (String(query.sql).startsWith('SELECT sql_statement')) {
            return Promise.resolve(
                statements.map((sql_statement) => ({
                    sql_statement,
                    source: 'external',
                }))
            )
        }
        return Promise.resolve([])
    })
}

describe('Allowlist', () => {
    it('should allow any query when the allowlist feature is disabled', async () => {
        const result = await isQueryAllowed({
            sql: 'DROP TABLE users',
            isEnabled: false,
            dataSource: mockDataSource,
            config: mockConfig,
        })

        expect(result).toBe(true)
        expect(executeQuery).not.toHaveBeenCalled()
    })

    it('should allow any query for the admin role', async () => {
        mockConfig.role = 'admin'

        const result = await isQueryAllowed({
            sql: 'DROP TABLE users',
            isEnabled: true,
            dataSource: mockDataSource,
            config: mockConfig,
        })

        expect(result).toBe(true)
        expect(executeQuery).not.toHaveBeenCalled()
    })

    it('should allow a query that is on the allowlist', async () => {
        allowlist('SELECT * FROM users')

        const result = await isQueryAllowed({
            sql: 'SELECT * FROM users',
            isEnabled: true,
            dataSource: mockDataSource,
            config: mockConfig,
        })

        expect(result).toBe(true)
    })

    it('should ignore a trailing semicolon when comparing statements', async () => {
        allowlist('SELECT * FROM users;')

        const result = await isQueryAllowed({
            sql: 'SELECT * FROM users',
            isEnabled: true,
            dataSource: mockDataSource,
            config: mockConfig,
        })

        expect(result).toBe(true)
    })

    it('should reject a query that is not on the allowlist', async () => {
        allowlist('SELECT * FROM users')

        await expect(
            isQueryAllowed({
                sql: 'SELECT * FROM secrets',
                isEnabled: true,
                dataSource: mockDataSource,
                config: mockConfig,
            })
        ).rejects.toThrow('Query not allowed')
    })

    it('should record a rejected query in the rejection table', async () => {
        allowlist('SELECT * FROM users')

        await expect(
            isQueryAllowed({
                sql: 'SELECT * FROM secrets',
                isEnabled: true,
                dataSource: mockDataSource,
                config: mockConfig,
            })
        ).rejects.toThrow('Query not allowed')

        expect(executeQuery).toHaveBeenCalledWith({
            sql: 'INSERT INTO tmp_allowlist_rejections (sql_statement, source) VALUES (?, ?)',
            params: ['SELECT * FROM secrets', 'external'],
        })
    })

    it('should return an error when no SQL is provided', async () => {
        allowlist('SELECT * FROM users')

        const result = await isQueryAllowed({
            sql: '',
            isEnabled: true,
            dataSource: mockDataSource,
            config: mockConfig,
        })

        expect(result).toBeInstanceOf(Error)
        expect((result as Error).message).toBe(
            'No SQL provided for allowlist check'
        )
    })

    it('should reject every query when the allowlist cannot be loaded', async () => {
        executeQuery.mockRejectedValue(new Error('database is down'))
        const consoleError = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {})

        await expect(
            isQueryAllowed({
                sql: 'SELECT * FROM users',
                isEnabled: true,
                dataSource: mockDataSource,
                config: mockConfig,
            })
        ).rejects.toThrow('Query not allowed')

        consoleError.mockRestore()
    })

    it('should ignore allowlist rows that belong to another source', async () => {
        executeQuery.mockResolvedValue([
            { sql_statement: 'SELECT * FROM users', source: 'other' },
        ])

        await expect(
            isQueryAllowed({
                sql: 'SELECT * FROM users',
                isEnabled: true,
                dataSource: mockDataSource,
                config: mockConfig,
            })
        ).rejects.toThrow('Query not allowed')
    })

    it('should load the allowlist from the source specific table', async () => {
        allowlist('SELECT * FROM users')

        await isQueryAllowed({
            sql: 'SELECT * FROM users',
            isEnabled: true,
            dataSource: mockDataSource,
            config: mockConfig,
        })

        expect(executeQuery).toHaveBeenCalledWith({
            sql: 'SELECT sql_statement, source FROM tmp_allowlist_queries WHERE source="external"',
        })
    })
})
