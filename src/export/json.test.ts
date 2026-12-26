import { describe, it, expect, vi, beforeEach } from 'vitest'
import { exportTableToJsonRoute } from './json'
import { collectStreamText } from './stream'
import { createSqliteTestContext } from './test-sqlite'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

describe('JSON Export Module', () => {
    let db: ReturnType<typeof createSqliteTestContext>['db']
    let dataSource: DataSource
    let config: StarbaseDBConfiguration

    beforeEach(() => {
        const context = createSqliteTestContext()
        db = context.db
        dataSource = context.dataSource
        config = context.config
    })

    it('should return a 404 response if table does not exist', async () => {
        const response = await exportTableToJsonRoute(
            'missing_table',
            dataSource,
            config
        )

        expect(response.status).toBe(404)
        const jsonResponse = (await response.json()) as { error: string }
        expect(jsonResponse.error).toBe("Table 'missing_table' does not exist.")
    })

    it('should return a JSON file when table data exists', async () => {
        db.exec(`
            CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
            INSERT INTO users (id, name) VALUES (1, 'Alice'), (2, 'Bob');
        `)

        const response = await exportTableToJsonRoute(
            'users',
            dataSource,
            config,
            { sleep: async () => {} }
        )

        expect(response.headers.get('Content-Type')).toBe('application/json')
        const json = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(JSON.parse(json)).toEqual([
            { id: 1, name: 'Alice' },
            { id: 2, name: 'Bob' },
        ])
        expect(json).toBe(
            JSON.stringify(
                [
                    { id: 1, name: 'Alice' },
                    { id: 2, name: 'Bob' },
                ],
                null,
                4
            )
        )
    })

    it('should return an empty JSON array when table has no data', async () => {
        db.exec(`CREATE TABLE empty_table (id INTEGER PRIMARY KEY);`)

        const response = await exportTableToJsonRoute(
            'empty_table',
            dataSource,
            config,
            { sleep: async () => {} }
        )

        const json = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(json).toBe('[]')
    })

    it('should escape special characters in JSON properly', async () => {
        db.exec(`
            CREATE TABLE special_chars (id INTEGER PRIMARY KEY, name TEXT, description TEXT);
            INSERT INTO special_chars (id, name, description) VALUES (1, 'Sahithi "The Best"', NULL);
            INSERT INTO special_chars (id, name, description) VALUES (2, NULL, 'New\nLine');
        `)

        const response = await exportTableToJsonRoute(
            'special_chars',
            dataSource,
            config,
            { sleep: async () => {} }
        )
        const json = await collectStreamText(
            response.body as ReadableStream<Uint8Array>
        )
        expect(JSON.parse(json)).toEqual([
            { id: 1, name: 'Sahithi "The Best"', description: null },
            { id: 2, name: null, description: 'New\nLine' },
        ])
    })

    it('should return a 500 response when an error occurs', async () => {
        const consoleErrorMock = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {})
        dataSource.rpc.executeQuery = vi
            .fn()
            .mockRejectedValue(new Error('Database Error')) as any

        const response = await exportTableToJsonRoute(
            'users',
            dataSource,
            config
        )

        expect(response.status).toBe(500)
        const jsonResponse = (await response.json()) as { error: string }
        expect(jsonResponse.error).toBe('Failed to export table to JSON')
        consoleErrorMock.mockRestore()
    })
})
