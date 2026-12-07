import { describe, it, expect, vi, beforeEach } from 'vitest'
import { exportTableToCsvRoute, formatCsvCell } from './csv'
import { executeTransaction } from '../operation'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

vi.mock('../operation', () => ({
    executeTransaction: vi.fn(),
}))

vi.mock('../utils', () => ({
    createResponse: vi.fn(
        (data, message, status) =>
            new Response(JSON.stringify({ result: data, error: message }), {
                status,
                headers: { 'Content-Type': 'application/json' },
            })
    ),
}))

let mockDataSource: DataSource
let mockConfig: StarbaseDBConfiguration

beforeEach(() => {
    vi.clearAllMocks()

    mockDataSource = {
        source: 'external',
        external: { dialect: 'sqlite' },
        rpc: {
            executeQuery: vi.fn(),
        },
    } as any

    mockConfig = {
        outerbaseApiKey: 'mock-api-key',
        role: 'admin',
        features: { allowlist: true, rls: true, rest: true },
    }
})

describe('CSV Export Module', () => {
    it('should stream a CSV file when table data exists', async () => {
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([[{ name: 'users' }]])
            .mockResolvedValueOnce([
                [
                    {
                        __starbase_export_rowid__: 1,
                        id: 1,
                        name: 'Alice',
                        age: 30,
                    },
                    {
                        __starbase_export_rowid__: 2,
                        id: 2,
                        name: 'Bob',
                        age: 25,
                    },
                ],
            ])

        const response = await exportTableToCsvRoute(
            'users',
            mockDataSource,
            mockConfig
        )

        expect(response.body).toBeInstanceOf(ReadableStream)
        expect(response.headers.get('Content-Type')).toBe('text/csv')
        expect(response.headers.get('Content-Disposition')).toBe(
            'attachment; filename="users_export.csv"'
        )
        expect(await response.text()).toBe(
            'id,name,age\n1,Alice,30\n2,Bob,25\n'
        )
    })

    it('should stream large tables across multiple paginated batches with a single header row', async () => {
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([[{ name: 'users' }]])
            .mockResolvedValueOnce([
                [
                    { __starbase_export_rowid__: 1, id: 1, name: 'Alice' },
                    { __starbase_export_rowid__: 2, id: 2, name: 'Bob' },
                ],
            ])
            .mockResolvedValueOnce([
                [{ __starbase_export_rowid__: 3, id: 3, name: 'Charlie' }],
            ])

        const response = await exportTableToCsvRoute(
            'users',
            mockDataSource,
            mockConfig,
            { batchSize: 2, breathingIntervalMs: 0 }
        )

        expect(await response.text()).toBe(
            'id,name\n1,Alice\n2,Bob\n3,Charlie\n'
        )
        expect(executeTransaction).toHaveBeenCalledTimes(3)
    })

    it('should return 404 if table does not exist', async () => {
        vi.mocked(executeTransaction).mockResolvedValueOnce([[]])

        const response = await exportTableToCsvRoute(
            'non_existent_table',
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(404)
        const jsonResponse: { error: string } = await response.json()
        expect(jsonResponse.error).toBe(
            "Table 'non_existent_table' does not exist."
        )
    })

    it('should handle empty table cleanly', async () => {
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([[{ name: 'empty_table' }]])
            .mockResolvedValueOnce([[]])

        const response = await exportTableToCsvRoute(
            'empty_table',
            mockDataSource,
            mockConfig
        )

        expect(response.headers.get('Content-Type')).toBe('text/csv')
        expect(await response.text()).toBe('')
    })

    it('should escape commas, quotes, newlines, CR, and null values in CSV cells', async () => {
        expect(formatCsvCell(null)).toBe('')
        expect(formatCsvCell(undefined)).toBe('')
        expect(formatCsvCell('line1\r\nline2')).toBe('"line1\r\nline2"')

        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([[{ name: 'special_chars' }]])
            .mockResolvedValueOnce([
                [
                    {
                        __starbase_export_rowid__: 1,
                        id: 1,
                        name: 'Sahithi, is',
                        bio: 'my forever "penguin"',
                        note: null,
                    },
                ],
            ])

        const response = await exportTableToCsvRoute(
            'special_chars',
            mockDataSource,
            mockConfig
        )

        expect(response.headers.get('Content-Type')).toBe('text/csv')
        expect(await response.text()).toBe(
            'id,name,bio,note\n1,"Sahithi, is","my forever ""penguin""",\n'
        )
    })

    it('should return 500 on an unexpected pre-flight error', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.mocked(executeTransaction).mockRejectedValueOnce(
            new Error('Database Error')
        )

        const response = await exportTableToCsvRoute(
            'users',
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(500)
        const jsonResponse: { error: string } = await response.json()
        expect(jsonResponse.error).toBe('Failed to export table to CSV')
    })

    it('should propagate mid-stream database errors to the consumer', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([[{ name: 'users' }]])
            .mockRejectedValueOnce(new Error('Stream Read Failed'))

        const response = await exportTableToCsvRoute(
            'users',
            mockDataSource,
            mockConfig
        )

        await expect(response.text()).rejects.toThrow('Stream Read Failed')
    })
})
