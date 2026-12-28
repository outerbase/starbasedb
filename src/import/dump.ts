import { createResponse } from '../utils'
import { DataSource } from '../types'
import { executeOperation } from '../export'
import { StarbaseDBConfiguration } from '../handler'

export function parseSqlStatements(sqlContent: string): string[] {
    const statements: string[] = []
    let current = ''
    let inSingleQuote = false
    let inDoubleQuote = false
    let inLineComment = false
    let inBlockComment = false

    for (let i = 0; i < sqlContent.length; i++) {
        const ch = sqlContent[i]
        const next = i + 1 < sqlContent.length ? sqlContent[i + 1] : ''

        if (inLineComment) {
            if (ch === '\n') {
                inLineComment = false
                if (current.trim().length > 0) {
                    current += '\n'
                }
            }
            continue
        }

        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false
                i++
            }
            continue
        }

        if (!inSingleQuote && !inDoubleQuote) {
            if (ch === '-' && next === '-') {
                inLineComment = true
                i++
                continue
            }
            if (ch === '/' && next === '*') {
                inBlockComment = true
                i++
                continue
            }
        }

        if (inSingleQuote) {
            current += ch
            if (ch === "'") {
                if (next === "'") {
                    current += next
                    i++
                } else {
                    inSingleQuote = false
                }
            }
            continue
        }

        if (inDoubleQuote) {
            current += ch
            if (ch === '"') {
                if (next === '"') {
                    current += next
                    i++
                } else {
                    inDoubleQuote = false
                }
            }
            continue
        }

        if (ch === "'") {
            inSingleQuote = true
            current += ch
            continue
        }

        if (ch === '"') {
            inDoubleQuote = true
            current += ch
            continue
        }

        if (ch === ';') {
            current += ch
            const trimmed = current.trim()
            if (trimmed.length > 0 && trimmed !== ';') {
                statements.push(trimmed)
            }
            current = ''
            continue
        }

        current += ch
    }

    const remaining = current.trim()
    if (remaining.length > 0) {
        statements.push(remaining)
    }

    return statements
}

export async function importDumpRoute(
    request: Request,
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<Response> {
    if (request.method !== 'POST') {
        return createResponse(undefined, 'Method not allowed', 405)
    }

    const contentType = request.headers.get('Content-Type')
    if (!contentType || !contentType.includes('multipart/form-data')) {
        return createResponse(
            undefined,
            'Content-Type must be multipart/form-data',
            400
        )
    }

    try {
        const formData = await request.formData()
        const sqlFile = formData.get('sqlFile')

        if (!sqlFile || !(sqlFile instanceof File)) {
            return createResponse(undefined, 'No SQL file uploaded', 400)
        }

        if (!sqlFile.name.endsWith('.sql')) {
            return createResponse(
                undefined,
                'Uploaded file must be a .sql file',
                400
            )
        }

        let sqlContent = await sqlFile.text()

        // Remove the SQLite format header if present
        if (sqlContent.startsWith('SQLite format 3')) {
            sqlContent = sqlContent.substring(sqlContent.indexOf('\n') + 1)
        }

        const sqlStatements = parseSqlStatements(sqlContent)

        const results = []
        for (const statement of sqlStatements) {
            try {
                const result = await executeOperation(
                    [{ sql: statement }],
                    dataSource,
                    config
                )
                results.push({ statement, success: true, result })
            } catch (error: any) {
                console.error(`Error executing statement: ${statement}`, error)
                results.push({
                    statement,
                    success: false,
                    error: error.message,
                })
            }
        }

        const successCount = results.filter((r) => r.success).length
        const failureCount = results.filter((r) => !r.success).length

        return createResponse(
            {
                message: `SQL dump import completed. ${successCount} statements succeeded, ${failureCount} failed.`,
                details: results,
            },
            undefined,
            failureCount > 0 ? 207 : 200
        )
    } catch (error: any) {
        console.error('Import Dump Error:', error)
        return createResponse(
            undefined,
            error.message || 'An error occurred while importing the SQL dump',
            500
        )
    }
}
