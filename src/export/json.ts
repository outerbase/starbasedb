import {
    checkTableExists,
    createStreamingExportResponse,
    ExportStreamOptions,
    streamTableBatches,
} from './index'
import { createResponse } from '../utils'
import { DataSource } from '../types'
import { StarbaseDBConfiguration } from '../handler'

function formatIndentedJsonItem(row: Record<string, any>): string {
    return JSON.stringify(row, null, 4)
        .split('\n')
        .map((line) => `    ${line}`)
        .join('\n')
}

async function* generateJsonChunks(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options?: ExportStreamOptions
): AsyncGenerator<string, void, unknown> {
    let hasRows = false

    for await (const batch of streamTableBatches(
        tableName,
        dataSource,
        config,
        options
    )) {
        let chunk = ''
        for (const row of batch) {
            if (!hasRows) {
                chunk += '[\n'
                hasRows = true
            } else {
                chunk += ',\n'
            }
            chunk += formatIndentedJsonItem(row)
        }
        if (chunk) {
            yield chunk
        }
    }

    yield hasRows ? '\n]' : '[]'
}

export async function exportTableToJsonRoute(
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
        const iterator = generateJsonChunks(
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
                    console.error('JSON Export Stream Error:', error)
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
            `${tableName}_export.json`,
            'application/json'
        )
    } catch (error: any) {
        console.error('JSON Export Error:', error)
        return createResponse(undefined, 'Failed to export table to JSON', 500)
    }
}
