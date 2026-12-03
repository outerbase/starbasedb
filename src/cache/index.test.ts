import { describe, it, expect, vi, beforeEach } from "vitest"
import { beforeQueryCache, afterQueryCache } from "./index"
import { DataSource } from "../types"

describe("Query Cache Module", () => {
  const executeQuery = vi.fn()
  const cachedDs = { source: "external", cache: true, cacheTTL: 60, external: { dialect: "sqlite" }, rpc: { executeQuery } } as unknown as DataSource
  const disabledDs = { source: "external", cache: false, external: { dialect: "sqlite" }, rpc: { executeQuery } } as unknown as DataSource
  beforeEach(() => vi.clearAllMocks())

  it("returns null in beforeQueryCache when cache is disabled or params exist", async () => {
    expect(await beforeQueryCache({ sql: "SELECT * FROM users", dataSource: disabledDs })).toBeNull()
    expect(await beforeQueryCache({ sql: "SELECT * FROM users WHERE id = ?", params: [1], dataSource: cachedDs })).toBeNull()
  })

  it("returns null for modifying SQL statements", async () => {
    expect(await beforeQueryCache({ sql: "DELETE FROM users", dataSource: cachedDs })).toBeNull()
    expect(executeQuery).not.toHaveBeenCalled()
  })

  it("returns cached result on cache hit before TTL expires", async () => {
    executeQuery.mockResolvedValueOnce([{ timestamp: new Date().toISOString(), ttl: 60, query: "SELECT * FROM users", results: JSON.stringify([{ id: 1 }]) }])
    const res = await beforeQueryCache({ sql: "SELECT * FROM users", dataSource: cachedDs })
    expect(res).toEqual([{ id: 1 }])
  })

  it("inserts new cache entry on afterQueryCache miss and updates on hit", async () => {
    executeQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([])
    await afterQueryCache({ sql: "SELECT * FROM users", result: [{ id: 1 }], dataSource: cachedDs })
    expect(executeQuery).toHaveBeenCalledTimes(2)
    expect(executeQuery.mock.calls[1][0].sql).toContain("INSERT INTO tmp_cache")

    executeQuery.mockResolvedValueOnce([{ 1: 1 }]).mockResolvedValueOnce([])
    await afterQueryCache({ sql: "SELECT * FROM users", result: [{ id: 2 }], dataSource: cachedDs })
    expect(executeQuery.mock.calls[3][0].sql).toContain("UPDATE tmp_cache")
  })
})
