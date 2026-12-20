import { getTableData, createExportResponse } from './index'
import { createResponse } from '../utils'
import { DataSource, QueryResult } from '../types'
import { StarbaseDBConfiguration } from '../handler'

async function* csvChunks(data: AsyncIterable<QueryResult[]>) {
    let first = true
    for await (const rows of data) {
        let chunk = ''
        if (first) {
            chunk = Object.keys(rows[0]).join(',') + '\n'
            first = false
        }
        for (const row of rows) {
            chunk +=
                Object.values(row)
                    .map((value) =>
                        typeof value === 'string' && /[,"\n\r]/.test(value)
                            ? '"' + value.replace(/"/g, '""') + '"'
                            : value
                    )
                    .join(',') + '\n'
        }
        yield chunk
    }
}

export async function exportTableToCsvRoute(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration
): Promise<Response> {
    try {
        const data = await getTableData(tableName, dataSource, config)

        if (data === null) {
            return createResponse(
                undefined,
                `Table '${tableName}' does not exist.`,
                404
            )
        }

        return createExportResponse(
            csvChunks(data),
            `${tableName}_export.csv`,
            'text/csv'
        )
    } catch (error: any) {
        console.error('CSV Export Error:', error)
        return createResponse(undefined, 'Failed to export table to CSV', 500)
    }
}
