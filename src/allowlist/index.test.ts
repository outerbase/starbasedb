import { describe, it, expect, vi, beforeEach } from 'vitest'
import { isQueryAllowed } from './index'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

let executeQuery: ReturnType<typeof vi.fn>
let dataSource: DataSource
let clientConfig: StarbaseDBConfiguration

function allowlistRows(statements: string[], source = 'internal') {
    return statements.map((sql_statement) => ({ sql_statement, source }))
}

beforeEach(() => {
    vi.restoreAllMocks()
    executeQuery = vi.fn()
    dataSource = {
        source: 'internal',
        rpc: { executeQuery },
    } as any
    clientConfig = {
        role: 'client',
        features: { allowlist: true, rls: false, rest: true },
    }
})

describe('isQueryAllowed - bypass rules', () => {
    it('allows any query when the feature is disabled', async () => {
        const result = await isQueryAllowed({
            sql: 'DROP TABLE users',
            isEnabled: false,
            dataSource,
            config: clientConfig,
        })

        expect(result).toBe(true)
        expect(executeQuery).not.toHaveBeenCalled()
    })

    it('allows any query for the admin role without loading the allowlist', async () => {
        const result = await isQueryAllowed({
            sql: 'DROP TABLE users',
            isEnabled: true,
            dataSource,
            config: { ...clientConfig, role: 'admin' },
        })

        expect(result).toBe(true)
        expect(executeQuery).not.toHaveBeenCalled()
    })
})

describe('isQueryAllowed - matching', () => {
    it('allows a query that exactly matches an allowlisted statement', async () => {
        executeQuery.mockResolvedValueOnce(
            allowlistRows(['SELECT * FROM users'])
        )

        await expect(
            isQueryAllowed({
                sql: 'SELECT * FROM users',
                isEnabled: true,
                dataSource,
                config: clientConfig,
            })
        ).resolves.toBe(true)
    })

    it('loads the allowlist scoped to the data source', async () => {
        executeQuery.mockResolvedValueOnce(
            allowlistRows(['SELECT * FROM users'])
        )

        await isQueryAllowed({
            sql: 'SELECT * FROM users',
            isEnabled: true,
            dataSource,
            config: clientConfig,
        })

        expect(executeQuery.mock.calls[0][0].sql).toContain(
            'FROM tmp_allowlist_queries WHERE source="internal"'
        )
    })

    it('treats a trailing semicolon and surrounding whitespace as equivalent', async () => {
        executeQuery.mockResolvedValueOnce(
            allowlistRows(['SELECT * FROM users;'])
        )

        await expect(
            isQueryAllowed({
                sql: '   SELECT * FROM users  ',
                isEnabled: true,
                dataSource,
                config: clientConfig,
            })
        ).resolves.toBe(true)
    })

    it('ignores keyword casing differences', async () => {
        executeQuery.mockResolvedValueOnce(
            allowlistRows(['SELECT id FROM users WHERE id = 1'])
        )

        await expect(
            isQueryAllowed({
                sql: 'select id from users where id = 1',
                isEnabled: true,
                dataSource,
                config: clientConfig,
            })
        ).resolves.toBe(true)
    })

    it('ignores allowlist rows that belong to another data source', async () => {
        executeQuery
            .mockResolvedValueOnce(
                allowlistRows(['SELECT * FROM users'], 'external')
            )
            .mockResolvedValueOnce([])

        await expect(
            isQueryAllowed({
                sql: 'SELECT * FROM users',
                isEnabled: true,
                dataSource,
                config: clientConfig,
            })
        ).rejects.toThrow('Query not allowed')
    })
})

describe('isQueryAllowed - rejections', () => {
    it('rejects a query on a different table and records it', async () => {
        executeQuery
            .mockResolvedValueOnce(allowlistRows(['SELECT * FROM users']))
            .mockResolvedValueOnce([])

        await expect(
            isQueryAllowed({
                sql: 'SELECT * FROM orders',
                isEnabled: true,
                dataSource,
                config: clientConfig,
            })
        ).rejects.toThrow('Query not allowed')

        expect(executeQuery).toHaveBeenCalledTimes(2)
        expect(executeQuery.mock.calls[1][0]).toEqual({
            sql: 'INSERT INTO tmp_allowlist_rejections (sql_statement, source) VALUES (?, ?)',
            params: ['SELECT * FROM orders', 'internal'],
        })
    })

    it('rejects a query that adds an extra condition to an allowed one', async () => {
        executeQuery
            .mockResolvedValueOnce(
                allowlistRows(['SELECT * FROM users WHERE id = 1'])
            )
            .mockResolvedValueOnce([])

        await expect(
            isQueryAllowed({
                sql: 'SELECT * FROM users WHERE id = 1 OR 1 = 1',
                isEnabled: true,
                dataSource,
                config: clientConfig,
            })
        ).rejects.toThrow('Query not allowed')
    })

    it('rejects a query with a different selected column list', async () => {
        executeQuery
            .mockResolvedValueOnce(allowlistRows(['SELECT id FROM users']))
            .mockResolvedValueOnce([])

        await expect(
            isQueryAllowed({
                sql: 'SELECT id, password FROM users',
                isEnabled: true,
                dataSource,
                config: clientConfig,
            })
        ).rejects.toThrow('Query not allowed')
    })

    it('rejects everything when the allowlist is empty', async () => {
        executeQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([])

        await expect(
            isQueryAllowed({
                sql: 'SELECT 1',
                isEnabled: true,
                dataSource,
                config: clientConfig,
            })
        ).rejects.toThrow('Query not allowed')
    })

    it('rejects everything when loading the allowlist fails', async () => {
        const consoleError = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {})
        executeQuery
            .mockRejectedValueOnce(new Error('db offline'))
            .mockResolvedValueOnce([])

        await expect(
            isQueryAllowed({
                sql: 'SELECT * FROM users',
                isEnabled: true,
                dataSource,
                config: clientConfig,
            })
        ).rejects.toThrow('Query not allowed')
        expect(consoleError).toHaveBeenCalledWith(
            'Error loading allowlist:',
            expect.any(Error)
        )
    })

    it('still rejects when recording the rejection fails', async () => {
        const consoleError = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {})
        executeQuery
            .mockResolvedValueOnce(allowlistRows(['SELECT * FROM users']))
            .mockRejectedValueOnce(new Error('insert failed'))

        await expect(
            isQueryAllowed({
                sql: 'DELETE FROM users',
                isEnabled: true,
                dataSource,
                config: clientConfig,
            })
        ).rejects.toThrow('Query not allowed')

        await vi.waitFor(() =>
            expect(consoleError).toHaveBeenCalledWith(
                'Error inserting rejected allowlist query:',
                expect.any(Error)
            )
        )
    })

    it('returns an error when no SQL is provided', async () => {
        executeQuery.mockResolvedValueOnce(
            allowlistRows(['SELECT * FROM users'])
        )

        const result = await isQueryAllowed({
            sql: '',
            isEnabled: true,
            dataSource,
            config: clientConfig,
        })

        expect(result).toBeInstanceOf(Error)
        expect((result as Error).message).toBe(
            'No SQL provided for allowlist check'
        )
    })

    it('surfaces SQL parse errors as thrown errors', async () => {
        executeQuery.mockResolvedValueOnce(
            allowlistRows(['SELECT * FROM users'])
        )

        await expect(
            isQueryAllowed({
                sql: 'SELEC * FORM users',
                isEnabled: true,
                dataSource,
                config: clientConfig,
            })
        ).rejects.toThrow()
    })
})
