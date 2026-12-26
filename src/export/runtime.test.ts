import { describe, expect, it } from 'vitest'
import { dumpFilename, isHttpUrl } from './runtime'

describe('dump runtime helpers', () => {
    it('builds dump filenames from UTC timestamps', () => {
        const filename = dumpFilename(
            'sql',
            new Date('2024-01-01T17:00:00.000Z')
        )
        expect(filename).toBe('dump_20240101-170000.sql')
    })

    it('validates callback URLs', () => {
        expect(isHttpUrl('https://example.com/hook')).toBe(true)
        expect(isHttpUrl('ftp://example.com/hook')).toBe(false)
        expect(isHttpUrl('not-a-url')).toBe(false)
    })
})
