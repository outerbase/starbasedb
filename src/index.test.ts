import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker, { type Env } from './index'
import { executeQuery, executeTransaction } from './operation'

const verify = vi.hoisted(() => vi.fn())
vi.mock('jose', () => ({ jwtVerify: verify, createRemoteJWKSet: vi.fn() }))

vi.mock('./do', () => ({ StarbaseDBDurableObject: class {} }))
vi.mock('./operation', () => ({
    executeQuery: vi.fn(),
    executeTransaction: vi.fn(),
}))

function setup(bindings: Partial<Env> = {}) {
    const rpc = { executeQuery: vi.fn().mockResolvedValue([]) }
    const get = vi.fn(() => ({ init: async () => rpc }))
    const env = {
        ADMIN_AUTHORIZATION_TOKEN: crypto.randomUUID(),
        CLIENT_AUTHORIZATION_TOKEN: crypto.randomUUID(),
        DATABASE_DURABLE_OBJECT: {
            idFromName: vi.fn().mockReturnValue('db'),
            get,
        },
        ...bindings,
    } as Env
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext

    function request(path: string, init?: RequestInit) {
        return worker.fetch(
            new Request('http://localhost' + path, init) as Parameters<
                typeof worker.fetch
            >[0],
            env,
            ctx
        )
    }
    return { env, get, request }
}

describe('Worker fetch', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        vi.spyOn(console, 'log').mockImplementation(() => {})
    })
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('answers CORS preflight before opening a database session', async () => {
        const { request, get } = setup()
        const response = await request('/query', { method: 'OPTIONS' })
        expect(response.status).toBe(204)
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
        expect(get).not.toHaveBeenCalled()
    })

    it.each([
        { authorization: '', status: 401 },
        { authorization: 'Bearer unknown', status: 400 },
    ])(
        'stops unauthorized requests with $status',
        async ({ authorization, status }) => {
            const { request } = setup()
            const response = await request('/query', {
                method: 'POST',
                headers: { authorization },
            })
            expect(response.status).toBe(status)
            expect(await response.json()).toEqual({
                error: 'Unauthorized request',
            })
            expect(executeQuery).not.toHaveBeenCalled()
        }
    )

    it('passes the selected source, region, role and cache setting to the query handler', async () => {
        const { request, env, get } = setup({
            REGION: 'weur',
            EXTERNAL_DB_TYPE: 'postgresql',
            ENABLE_ALLOWLIST: true,
        })
        vi.mocked(executeQuery).mockResolvedValueOnce([{ id: 1 }])
        const response = await request('/query?source=internal', {
            method: 'POST',
            headers: {
                Authorization: 'Bearer ' + env.CLIENT_AUTHORIZATION_TOKEN,
                'Content-Type': 'application/json',
                'X-Starbase-Source': 'External',
                'X-Starbase-Cache': 'true',
            },
            body: JSON.stringify({
                sql: 'SELECT id FROM users WHERE id = ?',
                params: [1],
            }),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ result: [{ id: 1 }] })
        expect(get).toHaveBeenCalledWith('db', { locationHint: 'weur' })
        expect(vi.mocked(executeQuery).mock.calls[0][0]).toMatchObject({
            sql: 'SELECT id FROM users WHERE id = ?',
            params: [1],
            isRaw: false,
            config: { role: 'client', features: { allowlist: true } },
            dataSource: {
                source: 'external',
                cache: true,
                external: { dialect: 'postgresql' },
            },
        })
    })

    it('routes raw transactions with admin privileges to the default source', async () => {
        const { request, env, get } = setup()
        const transaction = [
            { sql: 'SELECT 1' },
            { sql: 'SELECT ?', params: [2] },
        ]
        vi.mocked(executeTransaction).mockResolvedValueOnce([])
        const response = await request('/query/raw', {
            method: 'POST',
            headers: {
                Authorization: 'Bearer ' + env.ADMIN_AUTHORIZATION_TOKEN,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ transaction }),
        })
        expect(response.status).toBe(200)
        expect(get).toHaveBeenCalledWith('db')
        expect(vi.mocked(executeTransaction).mock.calls[0][0]).toMatchObject({
            queries: transaction,
            isRaw: true,
            config: { role: 'admin' },
            dataSource: { source: 'internal', cache: false },
        })
        expect(executeQuery).not.toHaveBeenCalled()
    })

    it.each([
        { bindings: { EXTERNAL_DB_TYPE: 'mysql' }, dialect: 'mysql' },
        {
            bindings: {
                EXTERNAL_DB_TYPE: 'sqlite',
                EXTERNAL_DB_TURSO_URI: 'https://example.test',
            },
            dialect: 'sqlite',
        },
    ])(
        'reports the configured $dialect database',
        async ({ bindings, dialect }) => {
            const { request, env } = setup(bindings)
            const response = await request('/status/database?source=external', {
                headers: { Authorization: env.CLIENT_AUTHORIZATION_TOKEN },
            })
            expect(response.status).toBe(200)
            expect(await response.json()).toMatchObject({
                result: { dialects: { external: dialect } },
            })
        }
    )

    it('uses the Hyperdrive binding for a source selected by query parameter', async () => {
        const { request, env } = setup({
            HYPERDRIVE: {
                connectionString: 'postgresql://example.test',
            } as Hyperdrive,
        })
        const response = await request('/status/database?source=hyperdrive', {
            headers: { Authorization: env.CLIENT_AUTHORIZATION_TOKEN },
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
            result: { dialects: { external: 'postgresql' } },
        })
    })

    it.each([
        { sub: 'user', status: 200, algorithm: 'RS256' },
        { sub: undefined, status: 400, algorithm: undefined },
    ])(
        'checks the JWT subject before dispatching requests ($status)',
        async ({ sub, status, algorithm }) => {
            const { request } = setup({
                AUTH_JWKS_ENDPOINT: 'https://example.test/keys',
                AUTH_ALGORITHM: algorithm,
            })
            verify.mockResolvedValueOnce({ payload: { sub } })
            const authorization = crypto.randomUUID()
            const response = await request('/status/database', {
                headers: { authorization },
            })
            expect(response.status).toBe(status)
            expect(verify).toHaveBeenCalledWith(authorization, undefined, {
                algorithms: algorithm ? [algorithm] : undefined,
            })
            if (!sub) {
                expect(await response.json()).toEqual({
                    error: 'Invalid JWT payload, subject not found.',
                })
            }
        }
    )

    it('accepts the client token from the query string on websocket upgrades', async () => {
        const { request, env } = setup()
        const response = await request(
            '/status/database?token=' + env.CLIENT_AUTHORIZATION_TOKEN,
            {
                headers: { Upgrade: 'websocket' },
            }
        )
        expect(response.status).toBe(200)
    })

    it('reports a missing external database configuration', async () => {
        const { request, env } = setup()
        const response = await request('/status/database?source=external', {
            headers: { Authorization: env.CLIENT_AUTHORIZATION_TOKEN },
        })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
            error: 'No external data sources available.',
        })
    })
})
