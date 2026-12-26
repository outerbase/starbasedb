import { executeOperation } from '.'
import { StarbaseDBConfiguration } from '../handler'
import { DataSource } from '../types'
import { createResponse } from '../utils'
import { generateSqlDumpChunks } from './dump-engine'
import { listDumpTables } from './reader'
import {
    DumpBucketAdapter,
    DumpJobFormat,
    startDumpJob,
    toPublicDumpStatus,
} from './dump-job'
import { DEFAULT_SYNC_DUMP_MAX_BYTES, DumpRuntimeOptions } from './runtime'
import { collectStreamText, streamFromAsyncGenerator } from './stream'

export interface DumpRouteOptions extends DumpRuntimeOptions {
    bucket?: DumpBucketAdapter
    syncMaxBytes?: number
    syncBudgetMs?: number
}

function queryFromDataSource(
    dataSource: DataSource,
    config: StarbaseDBConfiguration
) {
    return async (sql: string, params?: unknown[]) =>
        (await executeOperation(
            [{ sql, params }],
            dataSource,
            config
        )) as Record<string, unknown>[]
}

function parseDumpRequest(request?: Request): {
    async: boolean
    sync: boolean
    callbackUrl?: string
    format: DumpJobFormat
    tableName?: string
} {
    if (!request) {
        return { async: false, sync: false, format: 'sql' }
    }

    const url = new URL(request.url)
    const callbackUrl =
        url.searchParams.get('callbackUrl') ??
        url.searchParams.get('callback') ??
        request.headers.get('X-Callback-URL') ??
        undefined
    const formatParam = (url.searchParams.get('format') ?? 'sql').toLowerCase()
    const format: DumpJobFormat =
        formatParam === 'csv' || formatParam === 'json' ? formatParam : 'sql'

    return {
        async:
            url.searchParams.get('async') === '1' ||
            url.searchParams.get('async') === 'true' ||
            !!callbackUrl,
        sync:
            url.searchParams.get('sync') === '1' ||
            url.searchParams.get('sync') === 'true',
        callbackUrl: callbackUrl ?? undefined,
        format,
        tableName: url.searchParams.get('table') ?? undefined,
    }
}

async function shouldUseAsyncDump(
    dataSource: DataSource,
    parsed: ReturnType<typeof parseDumpRequest>,
    options: DumpRouteOptions
): Promise<boolean> {
    if (parsed.sync) {
        return false
    }
    if (parsed.async) {
        return true
    }
    if (!options.bucket) {
        return false
    }

    try {
        const stats = await dataSource.rpc.getStatistics()
        return (
            (stats?.databaseSize ?? 0) >
            (options.syncMaxBytes ?? DEFAULT_SYNC_DUMP_MAX_BYTES)
        )
    } catch {
        return false
    }
}

async function startAsyncDumpResponse(
    request: Request | undefined,
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    options: DumpRouteOptions,
    parsed: ReturnType<typeof parseDumpRequest>
): Promise<Response> {
    if (!options.bucket) {
        return createResponse(
            undefined,
            'Asynchronous dumps require a DUMP_BUCKET R2 binding.',
            400
        )
    }

    if (
        typeof dataSource.rpc.startDumpJob !== 'function' ||
        typeof dataSource.rpc.processDumpJob !== 'function'
    ) {
        return createResponse(
            undefined,
            'Asynchronous dumps are not available for this data source.',
            400
        )
    }

    const job = await dataSource.rpc.startDumpJob({
        format: parsed.format,
        tableName: parsed.tableName,
        callbackUrl: parsed.callbackUrl,
    })

    const processPromise = dataSource.rpc.processDumpJob(job.id)
    dataSource.executionContext?.waitUntil(
        processPromise.catch((error) => {
            console.error('Failed to continue dump job:', error)
        })
    )

    return createResponse(
        {
            ...toPublicDumpStatus(job),
            message:
                'Database dump started. Poll the status path or wait for the callback URL.',
        },
        undefined,
        202
    )
}

export async function dumpDatabaseRoute(
    dataSource: DataSource,
    config: StarbaseDBConfiguration,
    request?: Request,
    options: DumpRouteOptions = {}
): Promise<Response> {
    try {
        const parsed = parseDumpRequest(request)

        if (
            request?.method === 'POST' ||
            (await shouldUseAsyncDump(dataSource, parsed, options))
        ) {
            return startAsyncDumpResponse(
                request,
                dataSource,
                config,
                options,
                parsed
            )
        }

        const query = queryFromDataSource(dataSource, config)
        await listDumpTables(query)
        const stream = streamFromAsyncGenerator(
            generateSqlDumpChunks(query, options)
        )

        return new Response(stream, {
            headers: {
                'Content-Type': 'application/x-sqlite3',
                'Content-Disposition':
                    'attachment; filename="database_dump.sql"',
            },
        })
    } catch (error: any) {
        console.error('Database Dump Error:', error)
        return createResponse(undefined, 'Failed to create database dump', 500)
    }
}

export async function getDumpJobStatusRoute(
    dumpId: string,
    dataSource: DataSource
): Promise<Response> {
    try {
        if (typeof dataSource.rpc.getDumpJob !== 'function') {
            return createResponse(
                undefined,
                'Dump job status is not available for this data source.',
                400
            )
        }

        const job = await dataSource.rpc.getDumpJob(dumpId)
        if (!job) {
            return createResponse(undefined, 'Dump job not found.', 404)
        }

        return createResponse(toPublicDumpStatus(job), undefined, 200)
    } catch (error: any) {
        console.error('Dump Status Error:', error)
        return createResponse(undefined, 'Failed to fetch dump status', 500)
    }
}

export async function downloadDumpJobRoute(
    dumpId: string,
    dataSource: DataSource,
    bucket?: DumpBucketAdapter
): Promise<Response> {
    try {
        if (!bucket) {
            return createResponse(
                undefined,
                'DUMP_BUCKET R2 binding is required to download dump jobs.',
                400
            )
        }

        if (typeof dataSource.rpc.getDumpJob !== 'function') {
            return createResponse(
                undefined,
                'Dump job download is not available for this data source.',
                400
            )
        }

        const job = await dataSource.rpc.getDumpJob(dumpId)
        if (!job) {
            return createResponse(undefined, 'Dump job not found.', 404)
        }

        if (job.status !== 'complete') {
            return createResponse(
                toPublicDumpStatus(job),
                'Dump job is not complete yet.',
                409
            )
        }

        const object = await bucket.get(job.objectKey)
        if (!object?.body) {
            return createResponse(
                undefined,
                'Dump file was not found in R2.',
                404
            )
        }

        const contentType =
            job.format === 'csv'
                ? 'text/csv'
                : job.format === 'json'
                  ? 'application/json'
                  : 'application/sql'

        return new Response(object.body, {
            headers: {
                'Content-Type': contentType,
                'Content-Disposition': `attachment; filename="${job.filename}"`,
            },
        })
    } catch (error: any) {
        console.error('Dump Download Error:', error)
        return createResponse(undefined, 'Failed to download dump file', 500)
    }
}

export { collectStreamText }
