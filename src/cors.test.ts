import { describe, it, expect } from "vitest"
import { corsHeaders, corsPreflight } from "./cors"

describe("CORS Module", () => {
  it("exports expected default CORS headers", () => {
    expect(corsHeaders["Access-Control-Allow-Origin"]).toBe("*")
    expect(corsHeaders["Access-Control-Allow-Methods"]).toContain("OPTIONS")
    expect(corsHeaders["Access-Control-Allow-Headers"]).toContain("X-Data-Source")
  })

  it("returns 204 preflight response with CORS headers", () => {
    const res = corsPreflight()
    expect(res.status).toBe(204)
    expect(res.headers.get("Access-Control-Max-Age")).toBe("86400")
  })
})
