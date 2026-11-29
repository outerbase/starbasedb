import { StarbasePlugin } from '../../src/plugin'
import { StarbaseApp, StarbaseDBConfiguration, HonoContext } from '../../src/handler'

export class ReplicationPlugin extends StarbasePlugin {
    public override prefix: string = '/replicate'
    private externalUrl?: string

    constructor(opts?: { externalUrl?: string }) {
        super('starbasedb:replication', { requiresAuth: true })
        this.externalUrl = opts?.externalUrl
    }

    override async register(app: StarbaseApp) {
        app.post(this.prefix, async (c: HonoContext) => {
            const config = c.get('config') as StarbaseDBConfiguration
            if (config?.role !== 'admin') {
                return c.json({ error: 'Unauthorized' }, 403)
            }

            try {
                const body = await c.req.json<{ sourceUrl?: string; query?: string }>()
                const targetUrl = body.sourceUrl || this.externalUrl
                if (!targetUrl) {
                    return c.json({ error: 'Missing sourceUrl' }, 400)
                }

                const res = await fetch(targetUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ query: body.query || 'SELECT *' })
                })

                if (!res.ok) {
                    return c.json({ error: 'Failed to fetch from external source', status: res.status }, 502)
                }

                const data = await res.json()
                return c.json({ success: true, replicatedRows: Array.isArray(data) ? data.length : 1, data })
            } catch (err: any) {
                return c.json({ error: err?.message || 'Unknown error' }, 500)
            }
        })
    }
}
