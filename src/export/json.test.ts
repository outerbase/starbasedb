import { describe, it, expect, vi, beforeEach } from 'vitest'
import { exportTableToJsonRoute } from './json'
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
        rpc: { executeQuery: vi.fn() },
    } as any

    mockConfig = {
        outerbaseApiKey: 'mock-api-key',
        role: 'admin',
        features: { allowlist: true, rls: true, rest: true },
    }
})

describe('JSON Export Module', () => {
    it('should return a 404 response if table does not exist', async () => {
        vi.mocked(executeTransaction).mockResolvedValueOnce([[]])

        const response = await exportTableToJsonRoute(
            'missing_table',
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(404)
        const jsonResponse = (await response.json()) as { error: string }
        expect(jsonResponse.error).toBe("Table 'missing_table' does not exist.")
    })

    it('should stream a valid JSON array when table data exists', async () => {
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([[{ name: 'users' }]])
            .mockResolvedValueOnce([
                [
                    { __starbase_export_rowid__: 1, id: 1, name: 'Alice' },
                    { __starbase_export_rowid__: 2, id: 2, name: 'Bob' },
                ],
            ])

        const response = await exportTableToJsonRoute(
            'users',
            mockDataSource,
            mockConfig
        )

        expect(response.body).toBeInstanceOf(ReadableStream)
        expect(response.headers.get('Content-Type')).toBe('application/json')
        expect(response.headers.get('Content-Disposition')).toBe(
            'attachment; filename="users_export.json"'
        )

        const raw = await response.text()
        expect(JSON.parse(raw)).toEqual([
            { id: 1, name: 'Alice' },
            { id: 2, name: 'Bob' },
        ])
    })

    it('should stream valid JSON across multiple paginated batches', async () => {
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([[{ name: 'records' }]])
            .mockResolvedValueOnce([
                [
                    { __starbase_export_rowid__: 1, id: 1, label: 'one' },
                    { __starbase_export_rowid__: 2, id: 2, label: 'two' },
                ],
            ])
            .mockResolvedValueOnce([
                [
                    { __starbase_export_rowid__: 3, id: 3, label: 'three' },
                    { __starbase_export_rowid__: 4, id: 4, label: 'four' },
                ],
            ])
            .mockResolvedValueOnce([
                [{ __starbase_export_rowid__: 5, id: 5, label: 'five' }],
            ])

        const response = await exportTableToJsonRoute(
            'records',
            mockDataSource,
            mockConfig,
            { batchSize: 2, breathingIntervalMs: 0 }
        )

        const raw = await response.text()
        expect(JSON.parse(raw)).toEqual([
            { id: 1, label: 'one' },
            { id: 2, label: 'two' },
            { id: 3, label: 'three' },
            { id: 4, label: 'four' },
            { id: 5, label: 'five' },
        ])
        expect(executeTransaction).toHaveBeenCalledTimes(4)
    })

    it('should return an empty JSON array when table has no data', async () => {
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([[{ name: 'empty_table' }]])
            .mockResolvedValueOnce([[]])

        const response = await exportTableToJsonRoute(
            'empty_table',
            mockDataSource,
            mockConfig
        )

        expect(response.headers.get('Content-Type')).toBe('application/json')
        expect(await response.text()).toBe('[]')
    })

    it('should escape special characters in JSON properly', async () => {
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([[{ name: 'special_chars' }]])
            .mockResolvedValueOnce([
                [
                    {
                        __starbase_export_rowid__: 1,
                        id: 1,
                        name: 'Sahithi "The Best"',
                    },
                    {
                        __starbase_export_rowid__: 2,
                        id: 2,
                        description: 'New\nLine',
                    },
                ],
            ])

        const response = await exportTableToJsonRoute(
            'special_chars',
            mockDataSource,
            mockConfig
        )

        expect(response.headers.get('Content-Type')).toBe('application/json')
        const raw = await response.text()
        expect(JSON.parse(raw)).toEqual([
            { id: 1, name: 'Sahithi "The Best"' },
            { id: 2, description: 'New\nLine' },
        ])
    })

    it('should return a 500 response when a pre-flight error occurs', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.mocked(executeTransaction).mockRejectedValueOnce(
            new Error('Database Error')
        )

        const response = await exportTableToJsonRoute(
            'users',
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(500)
        const jsonResponse = (await response.json()) as { error: string }
        expect(jsonResponse.error).toBe('Failed to export table to JSON')
    })

    it('should propagate mid-stream errors to the consumer', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.mocked(executeTransaction)
            .mockResolvedValueOnce([[{ name: 'users' }]])
            .mockRejectedValueOnce(new Error('JSON Stream Read Failed'))

        const response = await exportTableToJsonRoute(
            'users',
            mockDataSource,
            mockConfig
        )

        await expect(response.text()).rejects.toThrow('JSON Stream Read Failed')
    })
})
