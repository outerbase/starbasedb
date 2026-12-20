import { DataSource } from '../types'
import { executeTransaction, queryBatches } from '../operation'
import { StarbaseDBConfiguration } from '../handler'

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
    // return results?.length > 0 ? results[0] : undefined
    return results.length > 0 && Array.isArray(results[0])
        ? results[0]
        : results
}

export function tableBatches(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration
) {
    const identifier = tableName.replace(/"/g, '""')
    return queryBatches(`SELECT * FROM "${identifier}";`, dataSource, config)
}

export async function getTableData(
    tableName: string,
    dataSource: DataSource,
    config: StarbaseDBConfiguration
) {
    const tables = await executeOperation(
        [
            {
                sql: "SELECT name FROM sqlite_master WHERE type='table' AND name=?;",
                params: [tableName],
            },
        ],
        dataSource,
        config
    )
    return tables.length ? tableBatches(tableName, dataSource, config) : null
}

export function createExportResponse(
    chunks: AsyncGenerator<string, void>,
    fileName: string,
    contentType: string
): Response {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>(
        {
            async pull(controller) {
                const chunk = await chunks.next()
                if (chunk.done) controller.close()
                else controller.enqueue(encoder.encode(chunk.value))
            },
            async cancel() {
                await chunks.return()
            },
        },
        { highWaterMark: 0 }
    )

    const headers = new Headers({
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${fileName}"`,
    })

    return new Response(body, { headers })
}
