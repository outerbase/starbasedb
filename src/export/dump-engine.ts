import { breathe, DumpRuntimeOptions, resolveDumpRuntime } from './runtime'
import {
    DumpQueryFn,
    DumpTable,
    listDumpSchemaObjects,
    listDumpTables,
    readTableBatch,
} from './reader'
import {
    ensureStatementTerminated,
    formatInsertStatement,
    quoteIdentifier,
} from './sql'

export const SQLITE_DUMP_HEADER = 'SQLite format 3\0'

export interface SqlDumpCursor {
    phase: 'header' | 'tables' | 'schema_objects' | 'footer' | 'done'
    tables: DumpTable[]
    tableIndex: number
    schemaEmitted: boolean
    lastRowid: number
    offset: number
    schemaObjectsEmitted: boolean
}

export function createSqlDumpCursor(tables: DumpTable[] = []): SqlDumpCursor {
    return {
        phase: 'header',
        tables,
        tableIndex: 0,
        schemaEmitted: false,
        lastRowid: 0,
        offset: 0,
        schemaObjectsEmitted: false,
    }
}

export async function* generateSqlDumpChunks(
    query: DumpQueryFn,
    options: DumpRuntimeOptions & { cursor?: SqlDumpCursor } = {}
): AsyncGenerator<string, SqlDumpCursor, void> {
    const runtime = resolveDumpRuntime(options)
    let sliceStartedAt = runtime.now()
    const cursor = options.cursor ?? createSqlDumpCursor()

    if (cursor.phase === 'header') {
        yield `${SQLITE_DUMP_HEADER}\nPRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n`
        cursor.tables = await listDumpTables(query)
        cursor.phase = 'tables'
        cursor.tableIndex = 0
        cursor.schemaEmitted = false
        cursor.lastRowid = 0
        cursor.offset = 0
        sliceStartedAt = await breathe(runtime, sliceStartedAt)
    }

    while (
        cursor.phase === 'tables' &&
        cursor.tableIndex < cursor.tables.length
    ) {
        const table = cursor.tables[cursor.tableIndex]

        if (!cursor.schemaEmitted) {
            const schemaSql = table.sql
                ? ensureStatementTerminated(table.sql)
                : `CREATE TABLE ${quoteIdentifier(table.name)} ();`
            yield `\n-- Table: ${table.name}\n${schemaSql}\n`
            cursor.schemaEmitted = true
            sliceStartedAt = await breathe(runtime, sliceStartedAt)
        }

        let tableDone = false
        while (!tableDone) {
            const batch = await readTableBatch(
                query,
                table,
                { lastRowid: cursor.lastRowid, offset: cursor.offset },
                runtime.batchSize
            )

            if (batch.rows.length) {
                yield batch.rows
                    .map((row) => formatInsertStatement(table.name, row))
                    .join('\n') + '\n'
            }

            cursor.lastRowid = batch.lastRowid
            cursor.offset = batch.offset
            tableDone = batch.done
            sliceStartedAt = await breathe(runtime, sliceStartedAt)
        }

        yield '\n'
        cursor.tableIndex += 1
        cursor.schemaEmitted = false
        cursor.lastRowid = 0
        cursor.offset = 0
    }

    if (cursor.phase === 'tables') {
        cursor.phase = 'schema_objects'
    }

    if (cursor.phase === 'schema_objects' && !cursor.schemaObjectsEmitted) {
        const objects = await listDumpSchemaObjects(query)
        if (objects.length) {
            yield '\n-- Indexes, views, and triggers\n' +
                objects
                    .map((object) => ensureStatementTerminated(object.sql))
                    .join('\n') +
                '\n'
        }
        cursor.schemaObjectsEmitted = true
        cursor.phase = 'footer'
        sliceStartedAt = await breathe(runtime, sliceStartedAt)
    }

    if (cursor.phase === 'footer') {
        yield '\nCOMMIT;\nPRAGMA foreign_keys=ON;\n'
        cursor.phase = 'done'
    }

    return cursor
}

export async function collectSqlDump(
    query: DumpQueryFn,
    options: DumpRuntimeOptions = {}
): Promise<string> {
    let dump = ''
    for await (const chunk of generateSqlDumpChunks(query, options)) {
        dump += chunk
    }
    return dump
}
