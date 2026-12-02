import { describe, it, expect, vi, beforeEach } from 'vitest'
import { StarbasePlugin, StarbasePluginRegistry } from './plugin'
import type { StarbaseApp, StarbaseDBConfiguration } from './handler'
import type { DataSource } from './types'

const mockApp = {} as StarbaseApp

class MockPlugin extends StarbasePlugin {
    async register(app: StarbaseApp): Promise<void> {
        console.log(`MockPlugin ${this.name} registered`)
    }

    async beforeQuery(opts: {
        sql: string
        params?: unknown[]
    }): Promise<{ sql: string; params?: unknown[] }> {
        return { sql: `${opts.sql} /* modified */`, params: opts.params }
    }

    async afterQuery(opts: { sql: string; result: any }): Promise<any> {
        return { ...opts.result, modified: true }
    }
}

class TestPlugin extends StarbasePlugin {}

describe('StarbasePlugin', () => {
    it('should throw an error when register() is called without implementation', async () => {
        const plugin = new TestPlugin('TestPlugin')

        await expect(plugin.register(mockApp)).rejects.toThrowError(
            'Method register is not implemented'
        )
    })

    it('should return unmodified SQL in beforeQuery()', async () => {
        const plugin = new TestPlugin('TestPlugin')

        const result = await plugin.beforeQuery({ sql: 'SELECT * FROM users' })

        expect(result).toEqual({
            sql: 'SELECT * FROM users',
            params: undefined,
        })
    })

    it('should return unmodified result in afterQuery()', async () => {
        const plugin = new TestPlugin('TestPlugin')

        const result = await plugin.afterQuery({
            sql: 'SELECT * FROM users',
            result: { data: [] },
            isRaw: false,
        })

        expect(result).toEqual({ data: [] })
    })
    it('should apply beforeQuery modifications in order', async () => {
        class PluginA extends StarbasePlugin {
            async beforeQuery(opts: {
                sql: any
                params?: any
                dataSource?: DataSource | undefined
                config?: StarbaseDBConfiguration | undefined
            }) {
                return { sql: `[A] ${opts.sql}`, params: opts.params }
            }
        }

        class PluginB extends StarbasePlugin {
            async beforeQuery(opts: {
                sql: any
                params?: any
                dataSource?: DataSource | undefined
                config?: StarbaseDBConfiguration | undefined
            }) {
                return { sql: `[B] ${opts.sql}`, params: opts.params }
            }
        }

        const pluginA = new PluginA('PluginA')
        const pluginB = new PluginB('PluginB')

        const registry = new StarbasePluginRegistry({
            app: mockApp,
            plugins: [pluginA, pluginB],
        })

        const result = await registry.beforeQuery({
            sql: 'SELECT * FROM users',
        })

        expect(result.sql).toBe('[B] [A] SELECT * FROM users')
    })
})

describe('StarbasePluginRegistry', () => {
    let registry: StarbasePluginRegistry
    let mockPlugin: MockPlugin

    beforeEach(() => {
        mockPlugin = new MockPlugin('MockPlugin')
        registry = new StarbasePluginRegistry({
            app: mockApp,
            plugins: [mockPlugin],
        })

        vi.spyOn(mockPlugin, 'register').mockResolvedValue(undefined)
        vi.spyOn(mockPlugin, 'beforeQuery')
        vi.spyOn(mockPlugin, 'afterQuery')
    })

    it('should register plugins correctly', async () => {
        await registry.init()

        expect(mockPlugin.register).toHaveBeenCalledWith(mockApp)
    })

    it('should handle UnimplementedError during registration', async () => {
        class BrokenPlugin extends StarbasePlugin {
            async register(app: StarbaseApp): Promise<void> {
                throw new Error('Some other error')
            }
        }

        const brokenPlugin = new BrokenPlugin('BrokenPlugin')
        const brokenRegistry = new StarbasePluginRegistry({
            app: mockApp,
            plugins: [brokenPlugin],
        })

        await expect(brokenRegistry.init()).rejects.toThrowError(
            'Some other error'
        )
    })

    it('should call beforeQuery on all plugins', async () => {
        const result = await registry.beforeQuery({
            sql: 'SELECT * FROM users',
        })

        expect(mockPlugin.beforeQuery).toHaveBeenCalled()
        expect(result.sql).toBe('SELECT * FROM users /* modified */')
    })

    it('should call each plugin beforeQuery exactly once per query', async () => {
        await registry.beforeQuery({
            sql: 'SELECT * FROM users',
            params: [1],
        })

        expect(mockPlugin.beforeQuery).toHaveBeenCalledTimes(1)
    })

    it('should pass chained sql, params, dataSource and config to each plugin', async () => {
        const dataSource = { source: 'internal' } as unknown as DataSource
        const config = { role: 'admin' } as unknown as StarbaseDBConfiguration

        class RewritePlugin extends StarbasePlugin {
            async beforeQuery(opts: { sql: string; params?: unknown[] }) {
                return { sql: `${opts.sql} WHERE id = ?`, params: [42] }
            }
        }

        const first = new RewritePlugin('RewritePlugin')
        const second = new TestPlugin('TestPlugin')
        const firstSpy = vi.spyOn(first, 'beforeQuery')
        const secondSpy = vi.spyOn(second, 'beforeQuery')

        const chained = new StarbasePluginRegistry({
            app: mockApp,
            plugins: [first, second],
        })

        const result = await chained.beforeQuery({
            sql: 'SELECT * FROM users',
            params: [-1],
            dataSource,
            config,
        })

        expect(firstSpy).toHaveBeenCalledTimes(1)
        expect(firstSpy).toHaveBeenCalledWith({
            sql: 'SELECT * FROM users',
            params: [-1],
            dataSource,
            config,
        })
        expect(secondSpy).toHaveBeenCalledTimes(1)
        expect(secondSpy).toHaveBeenCalledWith({
            sql: 'SELECT * FROM users WHERE id = ?',
            params: [42],
            dataSource,
            config,
        })
        expect(result).toEqual({
            sql: 'SELECT * FROM users WHERE id = ?',
            params: [42],
        })
    })

    it('should return the original query when no plugins are registered', async () => {
        const empty = new StarbasePluginRegistry({ app: mockApp, plugins: [] })

        const result = await empty.beforeQuery({
            sql: 'SELECT 1',
            params: [null],
        })

        expect(result).toEqual({ sql: 'SELECT 1', params: [null] })
    })

    it('should propagate errors thrown by a plugin beforeQuery', async () => {
        class FailingPlugin extends StarbasePlugin {
            async beforeQuery(): Promise<{ sql: string; params?: unknown[] }> {
                throw new Error('Query rejected')
            }
        }

        const failing = new StarbasePluginRegistry({
            app: mockApp,
            plugins: [new FailingPlugin('FailingPlugin')],
        })

        await expect(
            failing.beforeQuery({ sql: 'DELETE FROM users' })
        ).rejects.toThrowError('Query rejected')
    })

    it('should call afterQuery on all plugins', async () => {
        const result = await registry.afterQuery({
            sql: 'SELECT * FROM users',
            result: { data: [] },
            isRaw: false,
        })

        expect(mockPlugin.afterQuery).toHaveBeenCalled()
        expect(result).toEqual({ data: [], modified: true })
    })
})
