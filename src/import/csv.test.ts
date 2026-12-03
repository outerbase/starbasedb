import { describe, it, expect, vi, beforeEach } from "vitest"
import { importTableFromCsvRoute } from "./csv"
import { DataSource } from "../types"
import { StarbaseDBConfiguration } from "../handler"

vi.mock("../export", () => ({ executeOperation: vi.fn() }))
vi.mock("../utils", () => ({
  createResponse: vi.fn((data, message, status) =>
    new Response(JSON.stringify({ result: data, error: message }), { status, headers: { "Content-Type": "application/json" } })
  ),
}))

import { executeOperation } from "../export"

describe("CSV Import Module", () => {
  const ds = { source: "external", external: { dialect: "sqlite" }, rpc: { executeQuery: vi.fn() } } as unknown as DataSource
  const cfg = { outerbaseApiKey: "key", role: "admin", features: { allowlist: true, rls: true, rest: true } } as StarbaseDBConfiguration
  beforeEach(() => vi.clearAllMocks())

  it("returns 400 when request body is empty", async () => {
    const req = new Request("http://localhost", { method: "POST" })
    const res = await importTableFromCsvRoute("users", req, ds, cfg)
    expect(res.status).toBe(400)
  })

  it("returns 400 for unsupported Content-Type", async () => {
    const req = new Request("http://localhost", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "id,name\n1,Alice" })
    const res = await importTableFromCsvRoute("users", req, ds, cfg)
    expect(res.status).toBe(400)
  })

  it("returns 400 for empty or header-only CSV", async () => {
    const req = new Request("http://localhost", { method: "POST", headers: { "Content-Type": "text/csv" }, body: "id,name" })
    const res = await importTableFromCsvRoute("users", req, ds, cfg)
    expect(res.status).toBe(400)
  })

  it("imports text/csv rows successfully", async () => {
    vi.mocked(executeOperation).mockResolvedValue({ success: true } as any)
    const req = new Request("http://localhost", { method: "POST", headers: { "Content-Type": "text/csv" }, body: "id,name\n1,Alice\n2,Bob" })
    const res = await importTableFromCsvRoute("users", req, ds, cfg)
    expect(res.status).toBe(200)
    expect(executeOperation).toHaveBeenCalledTimes(2)
  })

  it("imports application/json with columnMapping and tracks failures", async () => {
    vi.mocked(executeOperation).mockResolvedValueOnce({ success: true } as any).mockRejectedValueOnce(new Error("duplicate"))
    const req = new Request("http://localhost", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: "user_id,full_name\n1,Alice\n2,Bob", columnMapping: { user_id: "id", full_name: "name" } }),
    })
    const res = await importTableFromCsvRoute("users", req, ds, cfg)
    expect(res.status).toBe(200)
    const json = await res.json() as any
    expect(json.result.failedStatements).toHaveLength(1)
  })
})
