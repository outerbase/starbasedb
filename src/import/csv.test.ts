import { describe, it, expect, vi, beforeEach } from 'vitest'
import { importTableFromCsvRoute } from './csv'
import { executeOperation } from '../export'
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

type Body = {
    result?: { message: string; failedStatements: any[] }
    error?: string
}

let dataSource: DataSource
let config: StarbaseDBConfiguration

beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(executeOperation).mockResolvedValue([])
    dataSource = {
        source: 'internal',
        rpc: { executeQuery: vi.fn() },
    } as any
    config = {
        role: 'admin',
        features: { allowlist: false, rls: false, rest: true },
    }
})

function post(body: BodyInit | null, contentType?: string) {
    const headers: Record<string, string> = {}
    if (contentType) headers['Content-Type'] = contentType
    return new Request('http://localhost/import/csv/users', {
        method: 'POST',
        headers,
        body,
    })
}

async function run(request: Request) {
    const response = await importTableFromCsvRoute(
        'users',
        request,
        dataSource,
        config
    )
    return { status: response.status, body: (await response.json()) as Body }
}

describe('CSV import - request validation', () => {
    it('returns 400 when the request has no body', async () => {
        const { status, body } = await run(
            new Request('http://localhost', { method: 'POST' })
        )

        expect(status).toBe(400)
        expect(body.error).toBe('Request body is empty')
        expect(executeOperation).not.toHaveBeenCalled()
    })

    it('returns 400 for an unsupported content type', async () => {
        const { status, body } = await run(post('a,b\n1,2', 'text/plain'))

        expect(status).toBe(400)
        expect(body.error).toBe('Unsupported Content-Type')
    })

    it('returns 400 when a multipart upload has no file field', async () => {
        const form = new FormData()
        form.append('other', 'value')

        const { status, body } = await run(
            new Request('http://localhost', { method: 'POST', body: form })
        )

        expect(status).toBe(400)
        expect(body.error).toBe('No file uploaded')
    })

    it('returns 400 when the CSV only has a header row', async () => {
        const { status, body } = await run(post('id,name', 'text/csv'))

        expect(status).toBe(400)
        expect(body.error).toBe('Invalid CSV format or empty data')
        expect(executeOperation).not.toHaveBeenCalled()
    })

    it('returns 500 when a JSON body cannot be parsed', async () => {
        const consoleError = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {})

        const { status, body } = await run(
            post('{not json', 'application/json')
        )

        expect(status).toBe(500)
        expect(body.error).toMatch(/^Failed to import CSV data: /)
        expect(consoleError).toHaveBeenCalled()
        consoleError.mockRestore()
    })
})

describe('CSV import - inserting rows', () => {
    it('imports raw text/csv rows as parameterized inserts', async () => {
        const { status, body } = await run(
            post('id,name\n1,Alice\n2,Bob', 'text/csv')
        )

        expect(status).toBe(200)
        expect(body.result?.message).toBe(
            'Imported 2 out of 2 records successfully. 0 records failed.'
        )
        expect(executeOperation).toHaveBeenCalledTimes(2)
        expect(executeOperation).toHaveBeenNthCalledWith(
            1,
            [
                {
                    sql: 'INSERT INTO users (id, name) VALUES (?, ?)',
                    params: ['1', 'Alice'],
                },
            ],
            dataSource,
            config
        )
        expect(executeOperation).toHaveBeenNthCalledWith(
            2,
            [
                {
                    sql: 'INSERT INTO users (id, name) VALUES (?, ?)',
                    params: ['2', 'Bob'],
                },
            ],
            dataSource,
            config
        )
    })

    it('keeps values out of the SQL string', async () => {
        await run(post("id,name\n1,Robert'); DROP TABLE users;--", 'text/csv'))

        const [[queries]] = vi.mocked(executeOperation).mock.calls
        expect(queries[0].sql).toBe(
            'INSERT INTO users (id, name) VALUES (?, ?)'
        )
        expect(queries[0].params).toEqual([
            '1',
            "Robert'); DROP TABLE users;--",
        ])
    })

    it('trims whitespace around headers and values', async () => {
        await run(post(' id , name \n 7 ,  Carol  ', 'text/csv'))

        expect(executeOperation).toHaveBeenCalledWith(
            [
                {
                    sql: 'INSERT INTO users (id, name) VALUES (?, ?)',
                    params: ['7', 'Carol'],
                },
            ],
            dataSource,
            config
        )
    })

    it('skips rows whose column count does not match the header', async () => {
        const { body } = await run(
            post('id,name\n1,Alice\n2\n3,Carol,extra\n4,Dan\n', 'text/csv')
        )

        expect(executeOperation).toHaveBeenCalledTimes(2)
        expect(body.result?.message).toBe(
            'Imported 2 out of 2 records successfully. 0 records failed.'
        )
    })

    it('accepts JSON-wrapped CSV and applies the column mapping', async () => {
        const { status } = await run(
            post(
                JSON.stringify({
                    data: 'id,full_name\n1,Alice',
                    columnMapping: { full_name: 'name' },
                }),
                'application/json'
            )
        )

        expect(status).toBe(200)
        expect(executeOperation).toHaveBeenCalledWith(
            [
                {
                    sql: 'INSERT INTO users (id, name) VALUES (?, ?)',
                    params: ['1', 'Alice'],
                },
            ],
            dataSource,
            config
        )
    })

    it('leaves unmapped columns unchanged', async () => {
        await run(
            post(
                JSON.stringify({
                    data: 'id,email\n1,a@example.com',
                    columnMapping: { missing: 'nothing' },
                }),
                'application/json'
            )
        )

        expect(vi.mocked(executeOperation).mock.calls[0][0][0].sql).toBe(
            'INSERT INTO users (id, email) VALUES (?, ?)'
        )
    })

    it('imports a CSV uploaded as a multipart file', async () => {
        const form = new FormData()
        form.append(
            'file',
            new File(['id,name\n1,Alice'], 'users.csv', { type: 'text/csv' })
        )

        const { status, body } = await run(
            new Request('http://localhost', { method: 'POST', body: form })
        )

        expect(status).toBe(200)
        expect(body.result?.message).toBe(
            'Imported 1 out of 1 records successfully. 0 records failed.'
        )
    })

    it('reports rows that fail to insert and continues with the rest', async () => {
        vi.mocked(executeOperation)
            .mockResolvedValueOnce([])
            .mockRejectedValueOnce(new Error('UNIQUE constraint failed'))
            .mockRejectedValueOnce({})

        const { status, body } = await run(
            post('id,name\n1,Alice\n1,Alice\n2,Bob', 'text/csv')
        )

        expect(status).toBe(200)
        expect(body.result?.message).toBe(
            'Imported 1 out of 3 records successfully. 2 records failed.'
        )
        expect(body.result?.failedStatements).toEqual([
            {
                statement: 'INSERT INTO users (id, name) VALUES (?, ?)',
                error: 'UNIQUE constraint failed',
            },
            {
                statement: 'INSERT INTO users (id, name) VALUES (?, ?)',
                error: 'Unknown error',
            },
        ])
    })
})
