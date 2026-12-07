import {
    checkTableExists,
    createStreamingExportResponse,
    ExportStreamOptions,
    streamTableBatches,
} from './index'
import { createResponse } from '../utils'
import { DataSource } from '../types'
import { StarbaseDBConfiguration } from '../handler'

export function formatCsvCell(value: unknown): string {
    if (value === null || value === undefined) {
        return ''
    }
    const str = typeof value === 'string' ? value : String(value)
    if (
        str.includes(',') ||
        str.includes('"') ||
        str.includes('\n') ||
        str.includes('\r')
    ) {
        return `"${str.replace(/"/g, '""')}"`
    }
    return str
}

async function* generateCsvChunks(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options?: ExportStreamOptions
): AsyncGenerator<string, void, unknown> {
    let headerEmitted = false
    let columns: string[] = []

    for await (const batch of streamTableBatches(
        tableName,
        dataSource,
        config,
        options
    )) {
        let chunk = ''
        for (const row of batch) {
            if (!headerEmitted) {
                columns = Object.keys(row)
                chunk += columns.map(formatCsvCell).join(',') + '\n'
                headerEmitted = true
            }
            chunk +=
                columns.map((col) => formatCsvCell(row[col])).join(',') + '\n'
        }
        if (chunk) {
            yield chunk
        }
    }
}

export async function exportTableToCsvRoute(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options?: ExportStreamOptions
): Promise<Response> {
    try {
        const exists = await checkTableExists(tableName, dataSource, config)

        if (!exists) {
            return createResponse(
                undefined,
                `Table '${tableName}' does not exist.`,
                404
            )
        }

        const encoder = new TextEncoder()
        const iterator = generateCsvChunks(
            tableName,
            dataSource,
            config,
            options
        )

        const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    const { value, done } = await iterator.next()
                    if (done) {
                        controller.close()
                        return
                    }
                    if (value.length > 0) {
                        controller.enqueue(encoder.encode(value))
                    }
                } catch (error) {
                    console.error('CSV Export Stream Error:', error)
                    controller.error(error)
                }
            },
            async cancel() {
                if (typeof iterator.return === 'function') {
                    await iterator.return()
                }
            },
        })

        return createStreamingExportResponse(
            stream,
            `${tableName}_export.csv`,
            'text/csv'
        )
    } catch (error: any) {
        console.error('CSV Export Error:', error)
        return createResponse(undefined, 'Failed to export table to CSV', 500)
    }
}
