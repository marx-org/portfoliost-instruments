import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { db, calls } = vi.hoisted(() => {
  const calls: Array<{ query: string; values: unknown[] }> = []
  const db = vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
    const query = Array.from(parts).join("?")
    calls.push({ query, values })
    if (query.includes("SELECT DISTINCT symbol")) {
      // DNP.WA: open position. NVDA: CLOSED position (is_open = false, quantity 0)
      // — the #110 regression: post-close splits must still be detected.
      // GHOST: third symbol whose provider answers "no splits" (#85).
      return [{ symbol: "DNP.WA" }, { symbol: "NVDA" }, { symbol: "GHOST" }]
    }
    if (query.includes("RETURNING status")) return [{ status: "pending" }]
    return []
  }) as any
  db.end = vi.fn()
  return { db, calls }
})

vi.mock("postgres", () => ({ default: vi.fn(() => db) }))

describe("split sync", () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    calls.length = 0
    db.mockClear()
    globalThis.fetch = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes("DNP.WA")) {
        // The prod case (#85): the provider cannot answer at all.
        return new Response(JSON.stringify({ status: "unavailable", provider: null, events: [] }), { status: 200 })
      }
      if (url.includes("GHOST")) {
        return new Response(JSON.stringify({ status: "confirmed_empty", provider: "fmp", events: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({
        status: "confirmed",
        provider: "fmp",
        events: [{
          symbol: "NVDA",
          effectiveDate: "2024-06-10",
          numerator: 10,
          denominator: 1,
          factor: 10,
          provider: "fmp",
        }],
      }), { status: 200 })
    }) as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it("scans distinct stock symbols and applies confirmed events", async () => {
    const { runSplitSync } = await import("./split-sync.js")
    const summary = await runSplitSync()

    expect(summary).toMatchObject({ symbols: 3, confirmed: 1, applied: 1, noSignal: 2, failed: 0 })
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/splits/NVDA"),
      expect.any(Object),
    )
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/internal/apply-split"),
      expect.objectContaining({ method: "POST" }),
    )
    expect(db).toHaveBeenCalled()
  })

  it("#85 — non-confirmed responses are not staged as candidates", async () => {
    const { runSplitSync } = await import("./split-sync.js")
    await runSplitSync()

    // Only the confirmed NVDA event is inserted; DNP.WA's `unavailable` and
    // GHOST's `confirmed_empty` carry no split signal and are logged, not
    // recorded. Before #85 every one of these became a pending candidate —
    // 11k junk rows in the review queue by 2026-12-18.
    const inserts = calls.filter((c) => c.query.includes("INSERT INTO instruments.split_candidates"))
    expect(inserts).toHaveLength(1)
    expect(inserts[0].values).toContain("NVDA")
  })

  it("#110 — the scan covers closed positions: no is_open or quantity filter", async () => {
    const { runSplitSync } = await import("./split-sync.js")
    await runSplitSync()

    const selectQueries = calls.filter((c) => c.query.includes("SELECT DISTINCT symbol"))
    expect(selectQueries.length).toBe(1)
    const query = selectQueries[0].query
    // The symbol source must be the whole stock history, not the open lots.
    expect(query).not.toMatch(/is_open/i)
    expect(query).not.toMatch(/quantity\s*<>?\s*0/i)
    expect(query).toMatch(/asset_type\s*=\s*'STOCK'/i)
    // The closed position's symbol (NVDA) was still fetched and its confirmed
    // split applied.
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/splits/NVDA"),
      expect.any(Object),
    )
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/internal/apply-split"),
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"symbol":"NVDA"'),
      }),
    )
  })
})
