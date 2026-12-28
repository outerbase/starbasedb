import { DataSource } from '../types'
import { executeTransaction } from '../operation'
import { StarbaseDBConfiguration } from '../handler'

export const DEFAULT_EXPORT_PAGE_SIZE = 1000

export function quoteSqlIdentifier(identifier: string): string {
    return `"${identifier.replace(/"/g, '""')}"`
}

export async function executeOperation(
    queries: { sql: string; params?: any[] }[],
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<any[]> {
    const results: any[] = (await executeTransaction({
        queries,
        isRaw: false,
        dataSource,
        config,
    })) as any[]
    return results.length > 0 && Array.isArray(results[0])
        ? results[0]
        : results
}

export async function tableExists(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<boolean> {
    const tableExistsResult = await executeOperation(
        [
            {
                sql: `SELECT name FROM sqlite_master WHERE type='table' AND name=?;`,
                params: [tableName],
            },
        ],
        dataSource,
        config
    )
    return Boolean(tableExistsResult && tableExistsResult.length > 0)
}

export async function* streamTableRows(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    pageSize: number = DEFAULT_EXPORT_PAGE_SIZE
): AsyncGenerator<Record<string, any>[], void, unknown> {
    const safePageSize = Math.max(1, Math.floor(pageSize))
    const quotedTable = quoteSqlIdentifier(tableName)
    let offset = 0

    while (true) {
        const rows = await executeOperation(
            [
                {
                    sql: `SELECT * FROM ${quotedTable} LIMIT ? OFFSET ?;`,
                    params: [safePageSize, offset],
                },
            ],
            dataSource,
            config
        )
        if (!rows || rows.length === 0) {
            break
        }
        yield rows
        if (rows.length < safePageSize) {
            break
        }
        offset += rows.length
    }
}

export async function getTableData(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    pageSize: number = DEFAULT_EXPORT_PAGE_SIZE
): Promise<any[] | null> {
    try {
        const exists = await tableExists(tableName, dataSource, config)
        if (!exists) {
            return null
        }

        const allRows: any[] = []
        for await (const batch of streamTableRows(
            tableName,
            dataSource,
            config,
            pageSize
        )) {
            allRows.push(...batch)
        }
        return allRows
    } catch (error: any) {
        console.error('Table Data Fetch Error:', error)
        throw error
    }
}

export function createExportResponse(
    data: any,
    fileName: string,
    contentType: string
): Response {
    const blob = new Blob([data], { type: contentType })

    const headers = new Headers({
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${fileName}"`,
    })

    return new Response(blob, { headers })
}
