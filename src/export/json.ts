import { getTableData, createExportResponse } from './index'
import { createResponse } from '../utils'
import { DataSource, QueryResult } from '../types'
import { StarbaseDBConfiguration } from '../handler'

async function* jsonChunks(data: AsyncIterable<QueryResult[]>) {
    let first = true
    for await (const rows of data) {
        // Strip only the outer array brackets, retaining pretty printing.
        const items = JSON.stringify(rows, null, 4).slice(1, -2)
        yield (first ? '[' : ',') + items
        first = false
    }
    yield first ? '[]' : '\n]'
}

export async function exportTableToJsonRoute(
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
            jsonChunks(data),
            `${tableName}_export.json`,
            'application/json'
        )
    } catch (error: any) {
        console.error('JSON Export Error:', error)
        return createResponse(undefined, 'Failed to export table to JSON', 500)
    }
}
