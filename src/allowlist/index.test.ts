import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DataSource } from '../types'
import { isQueryAllowed } from './index'

const sql = 'SELECT id, name FROM users'

function setup() {
    const executeQuery = vi
        .fn()
        .mockResolvedValueOnce([
            { source: 'internal', sql_statement: sql },
            { source: 'external', sql_statement: 'SELECT id FROM orders' },
        ])
        .mockResolvedValue([])
    const dataSource = {
        source: 'internal',
        rpc: { executeQuery },
    } as unknown as DataSource

    return {
        executeQuery,
        options: {
            sql,
            dataSource,
            isEnabled: true,
            config: { role: 'client' as const },
        },
    }
}

describe('isQueryAllowed', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it.each([
        { isEnabled: false, role: 'client' },
        { isEnabled: true, role: 'admin' },
    ] as const)(
        'skips storage for role=$role, enabled=$isEnabled',
        async ({ isEnabled, role }) => {
            const { options, executeQuery } = setup()
            await expect(
                isQueryAllowed({ ...options, isEnabled, config: { role } })
            ).resolves.toBe(true)
            expect(executeQuery).not.toHaveBeenCalled()
        }
    )

    it('matches equivalent SQL despite formatting and a trailing semicolon', async () => {
        const { options, executeQuery } = setup()
        await expect(
            isQueryAllowed({
                ...options,
                sql: '  select id,name from users;  ',
            })
        ).resolves.toBe(true)
        expect(executeQuery).toHaveBeenCalledTimes(1)
    })

    it.each([
        'SELECT id FROM orders',
        'SELECT id FROM users',
        'SELECT id, name FROM customers',
        'SELECT id, name FROM users WHERE id = 1',
    ])(
        'rejects and records an unlisted query for this source: %s',
        async (query) => {
            const { options, executeQuery } = setup()
            await expect(
                isQueryAllowed({ ...options, sql: query })
            ).rejects.toThrow('Query not allowed')
            expect(executeQuery).toHaveBeenLastCalledWith({
                sql: expect.stringContaining(
                    'INSERT INTO tmp_allowlist_rejections'
                ),
                params: [query, 'internal'],
            })
        }
    )

    it('distinguishes empty input from a rejected statement', async () => {
        const { options, executeQuery } = setup()
        await expect(isQueryAllowed({ ...options, sql: '' })).resolves.toEqual(
            new Error('No SQL provided for allowlist check')
        )
        expect(executeQuery).toHaveBeenCalledTimes(1)
    })

    it('denies the query even if loading and recording both fail', async () => {
        const { options, executeQuery } = setup()
        const error = new Error('Storage unavailable')
        executeQuery.mockReset().mockRejectedValue(error)
        const log = vi.spyOn(console, 'error').mockImplementation(() => {})
        await expect(isQueryAllowed(options)).rejects.toThrow(
            'Query not allowed'
        )
        expect(log).toHaveBeenCalledWith('Error loading allowlist:', error)
        expect(log).toHaveBeenCalledWith(
            'Error inserting rejected allowlist query:',
            error
        )
    })
})
