import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ResendPlugin } from './index'
describe('ResendPlugin', () => {
beforeEach(() => {
vi.restoreAllMocks()
})
it('should initialize with provided apiKey and plugin metadata', () => {
const plugin = new ResendPlugin({ apiKey: 're_test_12345' })
expect(plugin).toBeInstanceOf(ResendPlugin)
expect(plugin.apiKey).toBe('re_test_12345')
})
it('should initialize safely when options are omitted', () => {
const plugin = new ResendPlugin()
expect(plugin).toBeInstanceOf(ResendPlugin)
expect(plugin.apiKey).toBeUndefined()
})
it('should send email via Resend API and return parsed response', async () => {
const mockResponsePayload = { id: 'email_123' }
const fetchMock = vi.fn().mockResolvedValue({
ok: true,
json: vi.fn().mockResolvedValue(mockResponsePayload),
})
vi.stubGlobal('fetch', fetchMock)
const plugin = new ResendPlugin({ apiKey: 're_live_key' })
const result = await plugin.sendEmail(
    'sender@example.com',
    ['user@example.com'],
    'Test Subject',
    '<p>Hello</p>'
)

expect(fetchMock).toHaveBeenCalledTimes(1)
expect(fetchMock).toHaveBeenCalledWith(
    'https://api.resend.com/emails',
    {
        method: 'POST',
        headers: {
            Authorization: 'Bearer re_live_key',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            from: 'sender@example.com',
            to: ['user@example.com'],
            subject: 'Test Subject',
            html: '<p>Hello</p>',
        }),
    }
)
expect(result).toEqual(mockResponsePayload)
})
it('should throw API error message when Resend returns non-ok status', async () => {
vi.stubGlobal(
'fetch',
vi.fn().mockResolvedValue({
ok: false,
json: vi.fn().mockResolvedValue({ message: 'Invalid API key' }),
})
)
const plugin = new ResendPlugin({ apiKey: 'bad_key' })
await expect(
    plugin.sendEmail(
        'sender@example.com',
        ['user@example.com'],
        'Subject',
        '<p>Body</p>'
    )
).rejects.toThrow('Invalid API key')
})
it('should throw fallback error message when error payload has no message', async () => {
vi.stubGlobal(
'fetch',
vi.fn().mockResolvedValue({
ok: false,
json: vi.fn().mockResolvedValue({}),
})
)
const plugin = new ResendPlugin({ apiKey: 'bad_key' })
await expect(
    plugin.sendEmail(
        'sender@example.com',
        ['user@example.com'],
        'Subject',
        '<p>Body</p>'
    )
).rejects.toThrow('Failed to send email')
})
})
