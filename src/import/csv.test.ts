import { beforeEach, describe, expect, it, vi } from 'vitest'
import { executeOperation } from '../export'
import type { DataSource } from '../types'
import { importTableFromCsvRoute } from './csv'

vi.mock('../export', () => ({ executeOperation: vi.fn() }))

const dataSource = { source: 'internal' } as DataSource
const config = { role: 'client' } as const
const insert = 'INSERT INTO users (id, name) VALUES (?, ?)'

function importCsv(body?: string | FormData, contentType?: string) {
    const request = new Request('http://localhost/import/csv/users', {
        method: 'POST',
        headers: contentType ? { 'Content-Type': contentType } : {},
        body,
    })
    return importTableFromCsvRoute('users', request, dataSource, config)
}

describe('importTableFromCsvRoute', () => {
    beforeEach(() => {
        vi.mocked(executeOperation).mockReset().mockResolvedValue([])
    })

    it('trims CSV fields and skips rows with the wrong number of values', async () => {
        const response = await importCsv(
            ' id , name\r\n1, Alice \r\nincomplete\r\n2,Bob\r\n',
            'text/csv; charset=utf-8'
        )
        expect(response.status).toBe(200)
        expect(executeOperation).toHaveBeenCalledTimes(2)
        expect(executeOperation).toHaveBeenNthCalledWith(
            1,
            [{ sql: insert, params: ['1', 'Alice'] }],
            dataSource,
            config
        )
        expect(executeOperation).toHaveBeenNthCalledWith(
            2,
            [{ sql: insert, params: ['2', 'Bob'] }],
            dataSource,
            config
        )
        expect(await response.json()).toEqual({
            result: {
                message:
                    'Imported 2 out of 2 records successfully. 0 records failed.',
                failedStatements: [],
            },
        })
    })

    it('maps only the specified JSON-wrapped CSV headers and preserves empty fields', async () => {
        const response = await importCsv(
            JSON.stringify({
                data: 'id,display_name\n01,',
                columnMapping: { display_name: 'name' },
            }),
            'application/json'
        )
        expect(response.status).toBe(200)
        expect(executeOperation).toHaveBeenCalledWith(
            [{ sql: insert, params: ['01', ''] }],
            dataSource,
            config
        )
    })

    it('continues a file upload after a failed insert and reports the failure', async () => {
        const form = new FormData()
        form.append('file', new Blob(['id,name\n1,Alice\n2,Bob']), 'users.csv')
        vi.mocked(executeOperation).mockRejectedValueOnce(
            new Error('Duplicate id')
        )
        const response = await importCsv(form)
        expect(response.status).toBe(200)
        expect(executeOperation).toHaveBeenLastCalledWith(
            [{ sql: insert, params: ['2', 'Bob'] }],
            dataSource,
            config
        )
        expect(await response.json()).toEqual({
            result: {
                message:
                    'Imported 1 out of 2 records successfully. 1 records failed.',
                failedStatements: [
                    { statement: insert, error: 'Duplicate id' },
                ],
            },
        })
    })

    it.each([
        { body: undefined, type: 'text/csv', error: 'Request body is empty' },
        {
            body: 'id,name',
            type: 'text/csv',
            error: 'Invalid CSV format or empty data',
        },
        {
            body: 'id,name\n1,Alice',
            type: 'text/plain',
            error: 'Unsupported Content-Type',
        },
        { body: new FormData(), type: undefined, error: 'No file uploaded' },
    ])(
        'returns 400 without writing when $error',
        async ({ body, type, error }) => {
            const response = await importCsv(body, type)
            expect(response.status).toBe(400)
            expect(await response.json()).toEqual({ error })
            expect(executeOperation).not.toHaveBeenCalled()
        }
    )
})
