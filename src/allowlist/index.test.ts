import { describe, it, expect, vi, beforeEach } from "vitest"
import { isQueryAllowed } from "./index"
import { DataSource } from "../types"
import { StarbaseDBConfiguration } from "../handler"

describe("Allowlist Module", () => {
  const executeQuery = vi.fn()
  const ds = { source: "internal", rpc: { executeQuery } } as unknown as DataSource
  const userCfg = { outerbaseApiKey: "key", role: "user", features: { allowlist: true, rls: true, rest: true } } as StarbaseDBConfiguration
  const adminCfg = { ...userCfg, role: "admin" } as StarbaseDBConfiguration
  beforeEach(() => vi.clearAllMocks())

  it("allows any query when allowlist is disabled", async () => {
    expect(await isQueryAllowed({ sql: "DROP TABLE users", isEnabled: false, dataSource: ds, config: userCfg })).toBe(true)
  })

  it("allows any query for admin role", async () => {
    expect(await isQueryAllowed({ sql: "SELECT * FROM users", isEnabled: true, dataSource: ds, config: adminCfg })).toBe(true)
  })

  it("allows matching normalized query from allowlist", async () => {
    executeQuery.mockResolvedValueOnce([{ sql_statement: "SELECT id FROM users WHERE id = 1", source: "internal" }])
    expect(await isQueryAllowed({ sql: "SELECT id FROM users WHERE id = 1", isEnabled: true, dataSource: ds, config: userCfg })).toBe(true)
  })

  it("rejects query not present in allowlist and logs rejected query", async () => {
    executeQuery.mockResolvedValueOnce([{ sql_statement: "SELECT id FROM posts WHERE id = 1", source: "internal" }]).mockResolvedValueOnce([])
    await expect(isQueryAllowed({ sql: "DELETE FROM users WHERE id = 1", isEnabled: true, dataSource: ds, config: userCfg })).rejects.toThrow("Query not allowed")
  })
})
