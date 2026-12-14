import { describe, it, expect, vi, beforeEach } from "vitest"
import { importDatabaseDumpRoute } from "./dump"
import { executeOperation } from "../export"
import { createResponse } from "../utils"
import type { DataSource } from "../types"
import type { StarbaseDBConfiguration } from "../handler"

vi.mock("../export", () => ({
  executeOperation: vi.fn(),
}))

vi.mock("../utils", () => ({
  createResponse: vi.fn(
    (data, message, status) =>
      new Response(JSON.stringify({ result: data, error: message }), {
        status,
        headers: { "Content-Type": "application/json" },
      })
  ),
}))

let mockDataSource: DataSource
let mockConfig: StarbaseDBConfiguration

beforeEach(() => {
  vi.clearAllMocks()

  mockDataSource = {
    source: "external",
    external: { dialect: "sqlite" },
    rpc: { executeQuery: vi.fn() },
  } as any

  mockConfig = {
    outerbaseApiKey: "mock-api-key",
    role: "admin",
    features: { allowlist: true, rls: true, rest: true },
  }
})

describe("Database Dump Import Module", () => {
  it("should return 405 when request method is not POST", async () => {
    const request = new Request("http://localhost/import/dump", {
      method: "GET",
    })

    const response = await importDatabaseDumpRoute(
      request,
      mockDataSource,
      mockConfig
    )

    expect(response.status).toBe(405)
    expect(createResponse).toHaveBeenCalledWith(
      undefined,
      "Method not allowed",
      405
    )
  })

  it("should return 400 when Content-Type is not multipart/form-data", async () => {
    const request = new Request("http://localhost/import/dump", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })

    const response = await importDatabaseDumpRoute(
      request,
      mockDataSource,
      mockConfig
    )

    expect(response.status).toBe(400)
    expect(createResponse).toHaveBeenCalledWith(
      undefined,
      "Content-Type must be multipart/form-data",
      400
    )
  })

  it("should return 400 when no sqlFile is provided in FormData", async () => {
    const formData = new FormData()
    const request = new Request("http://localhost/import/dump", {
      method: "POST",
      body: formData,
    })

    const response = await importDatabaseDumpRoute(
      request,
      mockDataSource,
      mockConfig
    )

    expect(response.status).toBe(400)
    expect(createResponse).toHaveBeenCalledWith(
      undefined,
      "No SQL file uploaded",
      400
    )
  })

  it("should return 400 when uploaded file does not end with .sql", async () => {
    const formData = new FormData()
    const badFile = new File(["SELECT 1;"], "backup.txt", {
      type: "text/plain",
    })
    formData.append("sqlFile", badFile)

    const request = new Request("http://localhost/import/dump", {
      method: "POST",
      body: formData,
    })

    const response = await importDatabaseDumpRoute(
      request,
      mockDataSource,
      mockConfig
    )

    expect(response.status).toBe(400)
    expect(createResponse).toHaveBeenCalledWith(
      undefined,
      "Uploaded file must be a .sql file",
      400
    )
  })

  it("should import valid .sql dump with SQLite format 3 header and return 200", async () => {
    vi.mocked(executeOperation).mockResolvedValue([])

    const sqlDump = [
      "SQLite format 3\0",
      "-- Table: users",
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);",
      "INSERT INTO users VALUES (1, 'Alice');",
    ].join("\n")

    const formData = new FormData()
    const sqlFile = new File([sqlDump], "database_dump.sql", {
      type: "application/x-sqlite3",
    })
    formData.append("sqlFile", sqlFile)

    const request = new Request("http://localhost/import/dump", {
      method: "POST",
      body: formData,
    })

    const response = await importDatabaseDumpRoute(
      request,
      mockDataSource,
      mockConfig
    )

    expect(response.status).toBe(200)
    expect(executeOperation).toHaveBeenCalledTimes(2)
  })

  it("should return 207 Multi-Status when some SQL statements fail", async () => {
    vi.mocked(executeOperation)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("UNIQUE constraint failed"))

    const sqlDump = [
      "CREATE TABLE users (id INTEGER PRIMARY KEY);",
      "INSERT INTO users VALUES (1);",
    ].join("\n")

    const formData = new FormData()
    const sqlFile = new File([sqlDump], "partial_dump.sql", {
      type: "application/sql",
    })
    formData.append("sqlFile", sqlFile)

    const request = new Request("http://localhost/import/dump", {
      method: "POST",
      body: formData,
    })

    const response = await importDatabaseDumpRoute(
      request,
      mockDataSource,
      mockConfig
    )

    expect(response.status).toBe(207)
    expect(executeOperation).toHaveBeenCalledTimes(2)
  })
})
