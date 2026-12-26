import { describe, it, expect, vi, beforeEach } from 'vitest'
import { exportTableToCsvRoute } from './csv'
import { collectStreamText } from './stream'
import { createSqliteTestContext } from './test-sqlite'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

describe('CSV Export Module', () => {
    let db: ReturnType<typeof createSqliteTestContext>['db']
    let dataSource: DataSource
    let config: StarbaseDBConfiguration

    beforeEach(() => {
        const context = createSqliteTestContext()
        db = context.db
        dataSource = context.dataSource
        config = context.config
    })

    it('should return a CSV file when table data exists', async () => {
        db.exec(`
            CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, age INTEGER);
            INSERT INTO users (id, name, age) VALUES (1, 'Alice', 30), (2, 'Bob', 25);
        `)

        const response = await exportTableToCsvRoute(
            'users',
            dataSource,
            config,
            { sleep: async () => {} }
        )

        expect(response.headers.get('Content-Type')).toBe('text/csv')
        expect(response.headers.get('Content-Disposition')).toBe(
            'attachment; filename="users_export.csv"'
        )
        const csv = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(csv).toBe('id,name,age\n1,Alice,30\n2,Bob,25\n')
    })

    it('should return 404 if table does not exist', async () => {
        const response = await exportTableToCsvRoute(
            'non_existent_table',
            dataSource,
            config
        )

        expect(response.status).toBe(404)
        const jsonResponse: { error: string } = await response.json()
        expect(jsonResponse.error).toBe(
            "Table 'non_existent_table' does not exist."
        )
    })

    it('should handle empty table', async () => {
        db.exec(`CREATE TABLE empty_table (id INTEGER PRIMARY KEY, name TEXT);`)

        const response = await exportTableToCsvRoute(
            'empty_table',
            dataSource,
            config,
            { sleep: async () => {} }
        )

        expect(response.headers.get('Content-Type')).toBe('text/csv')
        const csv = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(csv).toBe('')
    })

    it('should escape commas and quotes in CSV values', async () => {
        db.exec(`
            CREATE TABLE special_chars (id INTEGER PRIMARY KEY, name TEXT, bio TEXT);
            INSERT INTO special_chars (id, name, bio) VALUES (1, 'Sahithi, is', 'my forever "penguin"');
        `)

        const response = await exportTableToCsvRoute(
            'special_chars',
            dataSource,
            config,
            { sleep: async () => {} }
        )
        const csv = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(csv).toBe(
            'id,name,bio\n1,"Sahithi, is","my forever ""penguin"""\n'
        )
    })

    it('should return 500 on an unexpected error', async () => {
        const consoleErrorMock = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {})
        dataSource.rpc.executeQuery = vi
            .fn()
            .mockRejectedValue(new Error('Database Error')) as any

        const response = await exportTableToCsvRoute(
            'users',
            dataSource,
            config
        )

        expect(response.status).toBe(500)
        const jsonResponse: { error: string } = await response.json()
        expect(jsonResponse.error).toBe('Failed to export table to CSV')
        consoleErrorMock.mockRestore()
    })
})
