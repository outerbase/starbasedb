import { describe, it, expect } from 'vitest'
import { ReplicationPlugin } from './index'
import { Hono } from 'hono'

describe('ReplicationPlugin', () => {
    it('should register and expose replication endpoint', async () => {
        const plugin = new ReplicationPlugin({ externalUrl: 'https://example.com/api' })
        const app = new Hono() as any
        await plugin.register(app)
        expect(plugin.prefix).toBe('/replicate')
    })
})
