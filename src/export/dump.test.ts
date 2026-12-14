import { describe, it, expect, vi, beforeEach } from "vitest"
import { dumpDatabaseRoute } from "./dump"
import { executeOperation } from "."
import { createResponse } from "../utils"
import type { DataSource } from "../types"
import type { StarbaseDBConfiguration } from "../handler"

vi.mock(".", () => ({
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

describe("Database Dump Export Module", () => {
  it("should export an empty database with SQLite header and attachment headers", async () => {
    vi.mocked(executeOperation).mockResolvedValueOnce([])

    const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toBe("application/x-sqlite3")
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="database_dump.sql"'
    )

    const text = await response.text()
    expect(text).toBe("SQLite format 3\0")
    expect(executeOperation).toHaveBeenCalledTimes(1)
  })

  it("should export table schemas and escape single quotes in string values", async () => {
    vi.mocked(executeOperation)
      .mockResolvedValueOnce([{ name: "users" }, { name: "posts" }])
      .mockResolvedValueOnce([
        { sql: "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)" },
      ])
      .mockResolvedValueOnce([
        { id: 1, name: "Alice" },
        { id: 2, name: "O'Reilly" },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const response = await dumpDatabaseRoute(mockDataSource, mockConfig)
    expect(response.status).toBe(200)

    const dump = await response.text()
    expect(dump).toContain("-- Table: users")
    expect(dump).toContain(
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);"
    )
    expect(dump).toContain("INSERT INTO users VALUES (1, 'Alice');")
    expect(dump).toContain("INSERT INTO users VALUES (2, 'O''Reilly');")
    expect(dump).not.toContain("-- Table: posts")
  })

  it("should return 500 response when executeOperation throws an error", async () => {
    vi.mocked(executeOperation).mockRejectedValueOnce(
      new Error("Database connection lost")
    )

    const response = await dumpDatabaseRoute(mockDataSource, mockConfig)

    expect(response.status).toBe(500)
    expect(createResponse).toHaveBeenCalledWith(
      undefined,
      "Failed to create database dump",
      500
    )
  })
})
