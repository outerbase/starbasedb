import { describe, it, expect } from "vitest"
import { createResponse } from "./utils"

describe("Utils Module", () => {
  it("creates a JSON success response with CORS headers", async () => {
    const res = createResponse({ rows: [1, 2] }, undefined, 200)
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toBe("application/json")
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*")
    expect(await res.json()).toEqual({ result: { rows: [1, 2] } })
  })

  it("creates a JSON error response with custom status code", async () => {
    const res = createResponse(null, "Bad Request", 400)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ result: null, error: "Bad Request" })
  })
})
