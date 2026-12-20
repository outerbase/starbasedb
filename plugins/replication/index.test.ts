import { createClient, type Client, type InValue } from '@libsql/client'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StarbaseApp, StarbaseDBConfiguration } from '../../src/handler'
import type { DataSource } from '../../src/types'
import { ReplicationPlugin } from './index'

let local: Client
let remote: Client
let source: DataSource
const config: StarbaseDBConfiguration = { role: 'admin' }
const tables = [{ name: 'events', cursor: 'id' }]

// Exercise the SDK query path with a local SQLite source instead of HTTP.
vi.mock('@libsql/client/web', () => ({ createClient: () => remote }))
vi.mock('../../src/do', () => ({ StarbaseDBDurableObject: class {} }))
vi.mock('../interface', () => ({ InterfacePlugin: class {} }))

beforeEach(async () => {
    local = createClient({ url: ':memory:' })
    remote = createClient({ url: ':memory:' })
    await local.execute(
        'CREATE TABLE events (id INTEGER PRIMARY KEY, label TEXT NOT NULL)'
    )
    await remote.execute(
        'CREATE TABLE events (id INTEGER PRIMARY KEY, label TEXT)'
    )
    source = {
        source: 'internal',
        external: { dialect: 'sqlite', provider: 'turso', uri: '', token: '' },
        rpc: {
            executeQuery: async ({
                sql,
                params,
            }: {
                sql: string
                params?: InValue[]
            }) => (await local.execute({ sql, args: params ?? [] })).rows,
        } as unknown as DataSource['rpc'],
    }
})

afterEach(() => {
    local.close()
    remote.close()
    vi.unstubAllGlobals()
})

describe('ReplicationPlugin', () => {
    it('resumes each configured table independently across plugin instances', async () => {
        await local.execute('CREATE TABLE logs (seq INTEGER UNIQUE)')
        await remote.execute('CREATE TABLE logs (seq INTEGER UNIQUE)')
        await remote.execute('INSERT INTO logs VALUES (4), (2)')
        await remote.execute("INSERT INTO events VALUES (0, 'first')")
        const options = { tables: [...tables, { name: 'logs', cursor: 'seq' }] }
        expect(
            await new ReplicationPlugin(options).pull(source, config)
        ).toEqual([
            { table: 'events', inserted: 1 },
            { table: 'logs', inserted: 2 },
        ])

        await remote.execute("UPDATE events SET label = 'changed'")
        await remote.execute("INSERT INTO events VALUES (1, 'second')")
        await remote.execute('INSERT INTO logs VALUES (3), (5)')
        expect(
            await new ReplicationPlugin(options).pull(source, config)
        ).toEqual([
            { table: 'events', inserted: 1 },
            { table: 'logs', inserted: 1 },
        ])
        expect(
            (await local.execute('SELECT * FROM events ORDER BY id')).rows
        ).toEqual([
            { id: 0, label: 'first' },
            { id: 1, label: 'second' },
        ])
        expect(source.source).toBe('internal')
    })

    it('retries from the last successful write after a constraint failure', async () => {
        const plugin = new ReplicationPlugin({ tables })
        await remote.execute(
            "INSERT INTO events VALUES (1, 'one'), (2, NULL), (3, 'three')"
        )
        await expect(plugin.pull(source, config)).rejects.toThrow(/NOT NULL/)
        await remote.execute("UPDATE events SET label = 'two' WHERE id = 2")
        expect(await plugin.pull(source, config)).toEqual([
            { table: 'events', inserted: 2 },
        ])
        expect(await plugin.pull(source, config)).toEqual([
            { table: 'events', inserted: 0 },
        ])
    })

    it('bounds each pull and exposes SDK errors', async () => {
        const plugin = new ReplicationPlugin({ tables })
        await remote.execute(
            "WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 101) INSERT INTO events SELECT i, 'row' FROM ids"
        )
        expect(await plugin.pull(source, config)).toEqual([
            { table: 'events', inserted: 100 },
        ])
        expect(await plugin.pull(source, config)).toEqual([
            { table: 'events', inserted: 1 },
        ])
        await remote.execute('DROP TABLE events')
        await expect(plugin.pull(source, config)).rejects.toThrow(
            /no such table/
        )
    })

    it('restricts manual pulls to admins and binds a zero cursor with only an API key', async () => {
        const app: StarbaseApp = new Hono()
        const apiConfig: StarbaseDBConfiguration = {
            role: 'client',
            outerbaseApiKey: 'test',
        }
        const request = vi.fn().mockResolvedValue(
            Response.json({
                response: { results: { items: [{ id: 1, label: "O'Brien" }] } },
            })
        )
        vi.stubGlobal('fetch', request)
        await local.execute("INSERT INTO events VALUES (0, 'first')")
        app.use(async (c, next) => {
            c.set('config', apiConfig)
            c.set('dataSource', { ...source, external: undefined })
            await next()
        })
        await new ReplicationPlugin({ tables }).register(app)
        const pull = () => app.request('/replication/pull', { method: 'POST' })
        expect((await pull()).status).toBe(403)
        expect(request).not.toHaveBeenCalled()
        apiConfig.role = 'admin'
        expect(await (await pull()).json()).toEqual({
            result: [{ table: 'events', inserted: 1 }],
        })
        expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({
            query: 'SELECT * FROM "events" WHERE "id" > :param0 ORDER BY "id" ASC LIMIT 100',
            params: { param0: 0 },
        })
        expect(
            (await local.execute('SELECT label FROM events WHERE id = 1'))
                .rows[0].label
        ).toBe("O'Brien")
    })

    it('handles overlapping pulls without inserting the same row twice', async () => {
        const plugin = new ReplicationPlugin({ tables })
        await remote.execute("INSERT INTO events VALUES (1, 'one')")
        const results = await Promise.all([
            plugin.pull(source, config),
            plugin.pull(source, config),
        ])
        expect(results[0][0].inserted + results[1][0].inserted).toBe(1)
    })

    it('rejects a malformed API result instead of reporting a successful pull', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({})))
        const plugin = new ReplicationPlugin({ tables })
        await expect(
            plugin.pull(source, { ...config, outerbaseApiKey: 'test' })
        ).rejects.toThrow('Outerbase query failed')
    })

    it('only runs scheduled pulls when configured', async () => {
        const { default: worker } = await import('../../src')
        const init = vi.fn().mockResolvedValue(source.rpc)
        const env = {
            DATABASE_DURABLE_OBJECT: {
                idFromName: vi.fn(),
                get: () => ({ init }),
            },
            EXTERNAL_DB_TYPE: 'sqlite',
            EXTERNAL_DB_TURSO_URI: 'test',
        } as unknown as import('../../src').Env
        const event = {} as ScheduledController
        const ctx = {} as ExecutionContext
        await worker.scheduled(event, env, ctx)
        expect(init).not.toHaveBeenCalled()

        env.REPLICATION_TABLES = tables
        await remote.execute("INSERT INTO events VALUES (1, 'scheduled')")
        await worker.scheduled(event, env, ctx)
        expect((await local.execute('SELECT * FROM events')).rows).toEqual([
            { id: 1, label: 'scheduled' },
        ])
    })

    it.each(['tmp_cache', 'invalid name', 'sqlite_master'])(
        'rejects invalid destinations %s',
        (name) => {
            expect(
                () =>
                    new ReplicationPlugin({ tables: [{ name, cursor: 'id' }] })
            ).toThrow()
        }
    )
})
