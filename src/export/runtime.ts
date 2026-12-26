export const DEFAULT_DUMP_BATCH_SIZE = 500
export const DEFAULT_BREATHING_INTERVAL_MS = 10
export const DEFAULT_WORK_SLICE_MS = 5_000
export const DEFAULT_WORK_SLICE_BREATHING_MS = 50
export const DEFAULT_ASYNC_SLICE_MS = 15_000
export const DEFAULT_SYNC_DUMP_MAX_BYTES = 16 * 1024 * 1024
export const DEFAULT_SYNC_DUMP_BUDGET_MS = 20_000
export const R2_MIN_PART_SIZE_BYTES = 5 * 1024 * 1024
export const DO_STORAGE_CHUNK_BYTES = 64 * 1024
export const DUMP_JOB_STORAGE_PREFIX = 'dump:job:'
export const DUMP_ACTIVE_JOB_KEY = 'dump:active'

export type DumpSleepFn = (ms: number) => Promise<void>
export type DumpNowFn = () => number

export interface DumpRuntimeOptions {
    batchSize?: number
    breathingIntervalMs?: number
    workSliceMs?: number
    workSliceBreathingMs?: number
    sleep?: DumpSleepFn
    now?: DumpNowFn
}

export function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

export function resolveDumpRuntime(
    options: DumpRuntimeOptions = {}
): Required<DumpRuntimeOptions> {
    return {
        batchSize: options.batchSize ?? DEFAULT_DUMP_BATCH_SIZE,
        breathingIntervalMs:
            options.breathingIntervalMs ?? DEFAULT_BREATHING_INTERVAL_MS,
        workSliceMs: options.workSliceMs ?? DEFAULT_WORK_SLICE_MS,
        workSliceBreathingMs:
            options.workSliceBreathingMs ?? DEFAULT_WORK_SLICE_BREATHING_MS,
        sleep: options.sleep ?? defaultSleep,
        now: options.now ?? Date.now,
    }
}

export async function breathe(
    runtime: Required<DumpRuntimeOptions>,
    sliceStartedAt: number
): Promise<number> {
    const elapsed = runtime.now() - sliceStartedAt
    const pauseMs =
        elapsed >= runtime.workSliceMs
            ? runtime.workSliceBreathingMs
            : runtime.breathingIntervalMs

    await runtime.sleep(pauseMs)
    return runtime.now()
}

export function dumpFilename(
    format: 'sql' | 'csv' | 'json' = 'sql',
    date: Date = new Date(),
    tableName?: string
): string {
    const pad = (value: number) => String(value).padStart(2, '0')
    const stamp = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(
        date.getUTCDate()
    )}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(
        date.getUTCSeconds()
    )}`

    if (format === 'sql') {
        return `dump_${stamp}.sql`
    }

    const safeTable = (tableName ?? 'table').replace(/[^A-Za-z0-9._-]+/g, '_')
    return `dump_${stamp}_${safeTable}.${format}`
}

export function isHttpUrl(value: string): boolean {
    try {
        const url = new URL(value)
        return url.protocol === 'http:' || url.protocol === 'https:'
    } catch {
        return false
    }
}
