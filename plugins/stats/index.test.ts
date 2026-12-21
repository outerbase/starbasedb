import { describe, it, expect, vi, beforeEach } from 'vitest'
import { StatsPlugin } from './index'
import { StarbaseApp } from '../../src/handler'
describe('StatsPlugin', () => {
let plugin: StatsPlugin
beforeEach(() => {
vi.clearAllMocks()
plugin = new StatsPlugin()
})
it('should initialize with default /_internal/stats prefix', () => {
expect(plugin).toBeInstanceOf(StatsPlugin)
expect(plugin.prefix).toBe('/_internal/stats')
})
it('should reject non-admin users with 400 status', async () => {
let middlewareHandler: any
let routeHandler: any
const mockApp = {
    use: vi.fn((fn) => {
        middlewareHandler = fn
    }),
    get: vi.fn((_path, fn) => {
        routeHandler = fn
    }),
} as unknown as StarbaseApp

await plugin.register(mockApp)

const mockContext = {
    get: vi.fn((key: string) => {
        if (key === 'config') return { role: 'user' }
        return undefined
    }),
}

await middlewareHandler(mockContext, vi.fn())
const res: Response = await routeHandler(mockContext, vi.fn())

expect(res.status).toBe(400)
expect(await res.text()).toBe('Unauthorized request')
})
it('should return database statistics and active plugins for admin users', async () => {
let middlewareHandler: any
let routeHandler: any
const mockApp = {
    use: vi.fn((fn) => {
        middlewareHandler = fn
    }),
    get: vi.fn((_path, fn) => {
        routeHandler = fn
    }),
} as unknown as StarbaseApp

await plugin.register(mockApp)

const mockDataSource = {
    rpc: {
        getStatistics: vi.fn().mockResolvedValue({
            tables: 4,
            totalRows: 120,
        }),
    },
    registry: {
        currentPlugins: vi.fn().mockReturnValue(['starbasedb:stats']),
    },
}

const mockContext = {
    get: vi.fn((key: string) => {
        if (key === 'config') return { role: 'admin' }
        if (key === 'dataSource') return mockDataSource
        return undefined
    }),
}

await middlewareHandler(mockContext, vi.fn())
const res: Response = await routeHandler(mockContext, vi.fn())

expect(res.status).toBe(200)
const json = await res.json()
expect(json.result).toEqual({
    tables: 4,
    totalRows: 120,
    plugins: ['starbasedb:stats'],
})
})
})
