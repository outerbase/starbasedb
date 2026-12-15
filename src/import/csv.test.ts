import { describe, it, expect, vi, beforeEach } from 'vitest'
import { importTableFromCsvRoute } from './csv'
import { executeOperation } from '../export'
import { createResponse } from '../utils'
import type { DataSource } from '../types'
import type { StarbaseDBConfiguration } from '../handler'

vi.mock('../export', () => ({
    executeOperation: vi.fn(),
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

const mockedExecuteOperation = vi.mocked(executeOperation)

beforeEach(() => {
    vi.clearAllMocks()
    mockedExecuteOperation.mockResolvedValue(undefined as any)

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

function jsonRequest(body: any): Request {
    return new Request('http://localhost', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    })
}

describe('CSV Import Module', () => {
    it('should return 400 when the request body is empty', async () => {
        const request = new Request('http://localhost', { method: 'POST' })

        const response = await importTableFromCsvRoute(
            'users',
            request,
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(400)
        const body = (await response.json()) as { error?: string }
        expect(body.error).toBe('Request body is empty')
    })

    it('should return 400 for an unsupported Content-Type', async () => {
        const request = new Request('http://localhost', {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: 'name,age',
        })

        const response = await importTableFromCsvRoute(
            'users',
            request,
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(400)
        const body = (await response.json()) as { error?: string }
        expect(body.error).toBe('Unsupported Content-Type')
        expect(mockedExecuteOperation).not.toHaveBeenCalled()
    })

    it('should return 400 when a multipart upload contains no file', async () => {
        const formData = new FormData()
        formData.append('note', 'no file here')

        const request = new Request('http://localhost', {
            method: 'POST',
            body: formData,
        })

        const response = await importTableFromCsvRoute(
            'users',
            request,
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(400)
        const body = (await response.json()) as { error?: string }
        expect(body.error).toBe('No file uploaded')
    })

    it('should return 400 for empty CSV data', async () => {
        const request = new Request('http://localhost', {
            method: 'POST',
            headers: { 'Content-Type': 'text/csv' },
            body: '',
        })

        const response = await importTableFromCsvRoute(
            'users',
            request,
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(400)
        const body = (await response.json()) as { error?: string }
        expect(body.error).toBe('Invalid CSV format or empty data')
    })

    it('should skip rows whose column count does not match the header', async () => {
        const csv = 'name,age\nAlice,30\nBob\nCarol,25'
        const request = new Request('http://localhost', {
            method: 'POST',
            headers: { 'Content-Type': 'text/csv' },
            body: csv,
        })

        const response = await importTableFromCsvRoute(
            'users',
            request,
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(200)
        const body = (await response.json()) as {
            result?: { message?: string; failedStatements?: unknown[] }
        }
        expect(body.result?.message).toBe(
            'Imported 2 out of 2 records successfully. 0 records failed.'
        )
        expect(mockedExecuteOperation).toHaveBeenCalledTimes(2)
    })

    it('should insert one row per record with a parameterized statement', async () => {
        const csv = 'name,age\nAlice,30\nBob,41'
        const request = new Request('http://localhost', {
            method: 'POST',
            headers: { 'Content-Type': 'text/csv' },
            body: csv,
        })

        const response = await importTableFromCsvRoute(
            'users',
            request,
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(200)
        expect(mockedExecuteOperation).toHaveBeenCalledTimes(2)
        expect(mockedExecuteOperation).toHaveBeenNthCalledWith(
            1,
            [
                {
                    sql: 'INSERT INTO users (name, age) VALUES (?, ?)',
                    params: ['Alice', '30'],
                },
            ],
            mockDataSource,
            mockConfig
        )
        expect(mockedExecuteOperation).toHaveBeenNthCalledWith(
            2,
            [
                {
                    sql: 'INSERT INTO users (name, age) VALUES (?, ?)',
                    params: ['Bob', '41'],
                },
            ],
            mockDataSource,
            mockConfig
        )
    })

    it('should apply the column mapping to the inserted columns', async () => {
        const request = jsonRequest({
            data: 'name,age\nAlice,30',
            columnMapping: { name: 'full_name', age: 'years' },
        })

        const response = await importTableFromCsvRoute(
            'users',
            request,
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(200)
        expect(mockedExecuteOperation).toHaveBeenCalledWith(
            [
                {
                    sql: 'INSERT INTO users (full_name, years) VALUES (?, ?)',
                    params: ['Alice', '30'],
                },
            ],
            mockDataSource,
            mockConfig
        )
    })

    it('should keep unmapped columns under their original name', async () => {
        const request = jsonRequest({
            data: 'name,age\nAlice,30',
            columnMapping: { name: 'full_name' },
        })

        const response = await importTableFromCsvRoute(
            'users',
            request,
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(200)
        expect(mockedExecuteOperation).toHaveBeenCalledWith(
            [
                {
                    sql: 'INSERT INTO users (full_name, age) VALUES (?, ?)',
                    params: ['Alice', '30'],
                },
            ],
            mockDataSource,
            mockConfig
        )
    })

    it('should report failed statements without failing the whole import', async () => {
        mockedExecuteOperation
            .mockResolvedValueOnce(undefined as any)
            .mockRejectedValueOnce(new Error('constraint violation'))

        const csv = 'name,age\nAlice,30\nBob,41'
        const request = new Request('http://localhost', {
            method: 'POST',
            headers: { 'Content-Type': 'text/csv' },
            body: csv,
        })

        const response = await importTableFromCsvRoute(
            'users',
            request,
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(200)
        const body = (await response.json()) as {
            result?: {
                message?: string
                failedStatements?: { statement: string; error: string }[]
            }
        }
        expect(body.result?.message).toBe(
            'Imported 1 out of 2 records successfully. 1 records failed.'
        )
        expect(body.result?.failedStatements).toHaveLength(1)
        expect(body.result?.failedStatements?.[0]).toEqual({
            statement: 'INSERT INTO users (name, age) VALUES (?, ?)',
            error: 'constraint violation',
        })
    })

    it('should import CSV data uploaded as a file', async () => {
        const formData = new FormData()
        formData.append(
            'file',
            new File(['name,age\nAlice,30'], 'users.csv', { type: 'text/csv' })
        )

        const request = new Request('http://localhost', {
            method: 'POST',
            body: formData,
        })

        const response = await importTableFromCsvRoute(
            'users',
            request,
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(200)
        expect(mockedExecuteOperation).toHaveBeenCalledWith(
            [
                {
                    sql: 'INSERT INTO users (name, age) VALUES (?, ?)',
                    params: ['Alice', '30'],
                },
            ],
            mockDataSource,
            mockConfig
        )
    })

    it('should return 500 when the request body cannot be parsed as JSON', async () => {
        const request = new Request('http://localhost', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{not json',
        })

        const response = await importTableFromCsvRoute(
            'users',
            request,
            mockDataSource,
            mockConfig
        )

        expect(response.status).toBe(500)
        const body = (await response.json()) as { error?: string }
        expect(body.error).toContain('Failed to import CSV data:')
    })
})
