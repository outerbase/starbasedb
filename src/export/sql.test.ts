import { describe, expect, it } from 'vitest'
import { formatInsertStatement, formatSqlLiteral, quoteIdentifier } from './sql'

describe('SQL dump formatting', () => {
    it('quotes identifiers and escapes embedded quotes', () => {
        expect(quoteIdentifier('users')).toBe('"users"')
        expect(quoteIdentifier('weird"name')).toBe('"weird""name"')
        expect(quoteIdentifier('order details')).toBe('"order details"')
    })

    it('formats NULL, booleans, numbers, and escaped strings', () => {
        expect(formatSqlLiteral(null)).toBe('NULL')
        expect(formatSqlLiteral(undefined)).toBe('NULL')
        expect(formatSqlLiteral(true)).toBe('1')
        expect(formatSqlLiteral(false)).toBe('0')
        expect(formatSqlLiteral(42)).toBe('42')
        expect(formatSqlLiteral(Number.NaN)).toBe('NULL')
        expect(formatSqlLiteral("Alice's")).toBe("'Alice''s'")
    })

    it('formats blobs as hex literals', () => {
        expect(formatSqlLiteral(new Uint8Array([0x0a, 0x0b]))).toBe("X'0a0b'")
        expect(formatSqlLiteral(new Uint8Array([1, 2]).buffer)).toBe("X'0102'")
    })

    it('builds insert statements with quoted column names', () => {
        expect(
            formatInsertStatement('user data', {
                'first name': "O'Reilly",
                active: true,
                bio: null,
            })
        ).toBe(
            `INSERT INTO "user data" ("first name", "active", "bio") VALUES ('O''Reilly', 1, NULL);`
        )
    })
})
