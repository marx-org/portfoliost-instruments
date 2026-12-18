import { readFileSync } from "node:fs"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { eq, sql } from "drizzle-orm"
import { createTestDb } from "../db/test-db.js"
import type { DB } from "../db/index.js"
import { priceBarMetadata, tickerReference } from "../db/schema.js"
import { LOCAL_PRICE_BARS_SETUP_SQL } from "../db/price-bars.js"
import {
  backgroundUpsertBars,
  checkSplitBoundary,
  classifyJump,
  isRevertingExcursion,
  reversionThreshold,
  cooldownFor,
  describeFailure,
  getPriceBarSeries,
  hasGap,
  isTransientFailure,
  matchSplitFactor,
  normalizeAssetType,
  ohlcvToClose,
  lookupAssetType,
  upsertOverflowBars,
  queryView,
  recentlyFailed,
  stooqTickerFor,
  upstreamFor,
  seriesBaseCurrency,
  COOLDOWN_MS,
  TRANSIENT_COOLDOWN_MS,
} from "./price-bars.js"
import { resolveInstrumentCurrency } from "./instrument-currency.js"

vi.mock("../adapters/cachest.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../adapters/cachest.js")>()),
  fetchOhlcv: vi.fn(),
  fetchBondOhlcv: vi.fn(),
  fetchCryptoOhlcv: vi.fn(),
  fetchFundCategoryHistory: vi.fn(),
  fetchQuote: vi.fn(),
  fetchCryptoQuote: vi.fn(),
  fetchFixedincomeQuote: vi.fn(),
}))

import {
  fetchOhlcv,
  fetchBondOhlcv,
  fetchCryptoOhlcv,
  fetchFundCategoryHistory,
  fetchQuote,
  fetchCryptoQuote,
  fetchFixedincomeQuote,
  UpstreamError,
} from "../adapters/cachest.js"

const mockFetchOhlcv = vi.mocked(fetchOhlcv)
const mockFetchBondOhlcv = vi.mocked(fetchBondOhlcv)
const mockFetchCryptoOhlcv = vi.mocked(fetchCryptoOhlcv)
const mockFetchFundCategoryHistory = vi.mocked(fetchFundCategoryHistory)
const mockFetchQuote = vi.mocked(fetchQuote)
const mockFetchCryptoQuote = vi.mocked(fetchCryptoQuote)
const mockFetchFixedincomeQuote = vi.mocked(fetchFixedincomeQuote)

async function seedStooq(db: DB, symbol: string, rows: Array<[string, string]>) {
  for (const [date, close] of rows) {
    await db.execute(sql.raw(`
      INSERT INTO instruments.stooq_daily_us (ticker, period, date, close)
      VALUES ('${symbol}.US', 'd', '${date}', ${close});
    `))
  }
}

describe("price-bars (H3) service", () => {
  let db: DB
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]

  beforeAll(async () => {
    const t = await createTestDb()
    db = t.db
    client = t.client
    for (const stmt of LOCAL_PRICE_BARS_SETUP_SQL) {
      await db.execute(sql.raw(stmt))
    }
  })

  afterAll(async () => {
    await client.close()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it("queryView orders stooq ahead of openst for an overlapping date (deterministic)", async () => {
    await seedStooq(db, "AAPL", [["2026-07-29", "230.50000000000000"]])
    await db.execute(sql.raw(`
      INSERT INTO instruments.price_bars (symbol, date, close, source)
      VALUES ('AAPL', '2026-07-29', 338.19000000, 'openst');
    `))
    const rows = await queryView(db, "AAPL", "2026-07-29", "2026-07-29")
    expect(rows.map((r) => [r.date, Number(r.close), r.source])).toEqual([
      ["2026-07-29", 230.5, "stooq"],
      ["2026-07-29", 338.19, "openst"],
    ])
  })

  it("getPriceBarSeries serves one authoritative close per overlapping date (stooq wins)", async () => {
    // pfire-docs#84 — the view carries both rows for the date; the series
    // response must not. The split-adjusted stooq close is authoritative.
    await seedStooq(db, "OVR84", [["2026-07-30", "58.02500000000000"]])
    await db.execute(sql.raw(`
      INSERT INTO instruments.price_bars (symbol, date, close, source)
      VALUES ('OVR84', '2026-07-30', 333.43000000, 'openst');
    `))
    const series = await getPriceBarSeries(
      db,
      "OVR84",
      "2026-07-30",
      "2026-07-30",
      new Date("2026-07-31T00:00:00Z"),
    )
    expect(series.dates).toEqual(["2026-07-30"])
    expect(series.closes).toEqual([58.025])
  })

  it("queryView unifies stooq and overflow rows into an ordered series", async () => {
    await seedStooq(db, "AAPL", [["2026-01-02", "200.00000000"], ["2026-01-05", "205.00000000"]])
    await db.execute(sql.raw(`
      INSERT INTO instruments.price_bars (symbol, date, close, source)
      VALUES ('AAPL', '2026-01-06', 210.00000000, 'openst');
    `))
    const rows = await queryView(db, "AAPL", "2026-01-01", "2026-01-31")
    expect(rows.map((r) => [r.date, Number(r.close)])).toEqual([
      ["2026-01-02", 200],
      ["2026-01-05", 205],
      ["2026-01-06", 210],
    ])
  })

  it("returns the last close before a closed-day window only when requested", async () => {
    await seedStooq(db, "PREV82", [["2026-01-02", "200.00000000"], ["2026-01-05", "205.00000000"]])
    const now = new Date("2026-01-06T00:00:00Z")
    const ordinary = await getPriceBarSeries(db, "PREV82", "2026-01-04", "2026-01-04", now)
    const seeded = await getPriceBarSeries(db, "PREV82", "2026-01-04", "2026-01-04", now, {
      includePrevious: true,
    })

    expect(ordinary.dates).toEqual([])
    expect(seeded.dates).toEqual(["2026-01-02"])
    expect(seeded.closes).toEqual([200])
  })

  it("hasGap flakes only beyond the tolerance", () => {
    const now = new Date("2026-07-10T00:00:00Z")
    expect(hasGap("2026-07-09", now)).toBe(false) // 1 day
    expect(hasGap("2026-07-07", now)).toBe(false) // 3 days (weekend-tolerant floor)
    expect(hasGap("2026-07-06", now)).toBe(true) // 4 days
  })

  it("recentlyFailed honors the one-hour cooldown", () => {
    const now = new Date("2026-07-10T12:00:00Z")
    const freshFail = { lastFetchedAt: new Date("2026-07-10T11:30:00Z"), fetchStatus: "failed" }
    const oldFail = { lastFetchedAt: new Date("2026-07-10T10:00:00Z"), fetchStatus: "failed" }
    const ok = { lastFetchedAt: new Date("2026-07-10T11:30:00Z"), fetchStatus: "ok" }
    expect(recentlyFailed(freshFail, now)).toBe(true)
    expect(recentlyFailed(oldFail, now)).toBe(false)
    expect(recentlyFailed(ok, now)).toBe(false)
    expect(recentlyFailed(undefined, now)).toBe(false)
    // §63.5 — a refused-for-being-impossible fetch must also cool down, or the
    // next sweep re-fetches the whole history and refuses it again.
    expect(recentlyFailed({ lastFetchedAt: new Date("2026-07-10T11:30:00Z"), fetchStatus: "sanity_failed" }, now)).toBe(true)
  })

  it("getPriceBarSeries returns fresh series with stale=false when last date is recent", async () => {
    // stooq data ending yesterday → not stale
    await seedStooq(db, "MSFT", [["2026-07-09", "410.00000000"]])
    mockFetchOhlcv.mockResolvedValue([])
    const now = new Date("2026-07-10T00:00:00Z")
    const res = await getPriceBarSeries(db, "MSFT", "2026-07-01", "2026-07-10", now)
    expect(res.stale).toBe(false)
    expect(res.dates).toEqual(["2026-07-09"])
    expect(mockFetchOhlcv).not.toHaveBeenCalled()
  })

  it("getPriceBarSeries fetches missing days and writes them to overflow", async () => {
    await seedStooq(db, "GOOG", [["2026-06-01", "150.00000000"]])
    mockFetchOhlcv.mockResolvedValue([
      { date: "2026-07-08", close: 175.0 },
      { date: "2026-07-09", close: 176.5 },
    ])
    const now = new Date("2026-07-10T00:00:00Z")
    const res = await getPriceBarSeries(db, "GOOG", "2026-06-01", "2026-07-10", now)
    expect(res.stale).toBe(false)
    expect(res.closes).toEqual([150, 175, 176.5])
    // persisted to overflow
    const persisted = await db.execute(sql`
      select date from instruments.price_bars where symbol = 'GOOG' order by date
    `)
    expect((persisted.rows as Array<{ date: string }>).map((r) => r.date)).toEqual([
      "2026-07-08",
      "2026-07-09",
    ])
    // metadata marked ok
    const meta = await db.select().from(priceBarMetadata).where(sql`symbol = 'GOOG'`)
    expect(meta[0].fetchStatus).toBe("ok")
    // fetchOhlcv called with provider symbol (bare "GOOG"), not stooq ticker ("GOOG.US")
    expect(mockFetchOhlcv).toHaveBeenCalledWith("GOOG", expect.any(String), expect.any(String))
  })

  it("cold savings bonds gap-fill through the bond tier, never the equity walk (plan §37.1)", async () => {
    // ROD1035 is not in ticker_reference and has no price_bars row (fresh
    // after the openst bond import) — the gap fill must go straight to
    // fetchBondOhlcv, not degrade to stock and probe the equity providers.
    mockFetchBondOhlcv.mockResolvedValue([
      { date: "2026-07-08", close: 102.4 },
      { date: "2026-07-09", close: 102.42 },
    ])
    const now = new Date("2026-07-10T00:00:00Z")
    const res = await getPriceBarSeries(db, "ROD1035", "2026-07-01", "2026-07-10", now)
    expect(res.stale).toBe(false)
    expect(res.closes).toEqual([102.4, 102.42])
    // persisted to overflow with fetchStatus ok
    const persisted = await db.execute(sql`
      select date from instruments.price_bars where symbol = 'ROD1035' order by date
    `)
    expect((persisted.rows as Array<{ date: string }>).map((r) => r.date)).toEqual([
      "2026-07-08",
      "2026-07-09",
    ])
    const meta = await db.select().from(priceBarMetadata).where(sql`symbol = 'ROD1035'`)
    expect(meta[0].fetchStatus).toBe("ok")
    // bond tier only — the equity tier must never be probed for an emission
    expect(mockFetchBondOhlcv).toHaveBeenCalledWith("ROD1035", expect.any(String), expect.any(String))
    expect(mockFetchOhlcv).not.toHaveBeenCalled()
    expect(mockFetchCryptoOhlcv).not.toHaveBeenCalled()
  })

  it("serves stale data without fetching when a fetch failed within the hour", async () => {    await seedStooq(db, "NFLX", [["2026-06-01", "600.00000000"]])
    mockFetchOhlcv.mockRejectedValue(new UpstreamError("http://cachest/ohlcv/NFLX", 404))
    const t1 = new Date("2026-07-10T12:00:00Z")
    await getPriceBarSeries(db, "NFLX", "2026-06-01", "2026-07-10", t1) // triggers failing fetch
    const t2 = new Date("2026-07-10T12:30:00Z")
    const res = await getPriceBarSeries(db, "NFLX", "2026-06-01", "2026-07-10", t2)
    expect(res.stale).toBe(true)
    expect(res.closes).toEqual([600])
    // still only one upstream attempt
    expect(mockFetchOhlcv).toHaveBeenCalledTimes(1)
  })

  // --- §63.9.2: a transient failure must not park the symbol for an hour ----

  it("records the upstream status in last_error", async () => {
    await seedStooq(db, "AMZN", [["2026-06-01", "180.00000000"]])
    mockFetchOhlcv.mockRejectedValue(new UpstreamError("http://cachest/ohlcv/AMZN", 503))
    await getPriceBarSeries(db, "AMZN", "2026-06-01", "2026-07-10", new Date("2026-07-10T12:00:00Z"))
    const [meta] = await db.select().from(priceBarMetadata).where(eq(priceBarMetadata.symbol, "AMZN"))
    // §72.33 — permanence is persisted as a classification, so this no longer has
    // to be inferred from the message text.
    expect(meta.fetchStatus).toBe("failed_transient")
    // cachest's rate limiter answers 503 without ever calling the provider, so the
    // status is the only thing that distinguishes "we lost a race" from "no data"
    expect(meta.lastError).toContain("HTTP 503")
  })

  it("retries a transient 503 after minutes, not an hour", async () => {
    await seedStooq(db, "NVDA", [["2026-06-01", "120.00000000"]])
    mockFetchOhlcv
      .mockRejectedValueOnce(new UpstreamError("http://cachest/ohlcv/NVDA", 503))
      .mockResolvedValue([{ date: "2026-07-09", close: 125.0 }])
    const t1 = new Date("2026-07-10T12:00:00Z")
    await getPriceBarSeries(db, "NVDA", "2026-06-01", "2026-07-10", t1)
    // 6 minutes later: past the transient cooldown, far short of the hourly one
    const t2 = new Date("2026-07-10T12:06:00Z")
    const res = await getPriceBarSeries(db, "NVDA", "2026-06-01", "2026-07-10", t2)
    expect(mockFetchOhlcv).toHaveBeenCalledTimes(2)
    expect(res.stale).toBe(false)
    expect(res.closes).toContain(125)
    const [meta] = await db.select().from(priceBarMetadata).where(eq(priceBarMetadata.symbol, "NVDA"))
    expect(meta.fetchStatus).toBe("ok")
    expect(meta.lastError).toBeNull()
  })

  it("keeps the hour-long breaker for a 404 (no such history upstream)", async () => {
    await seedStooq(db, "TSLA", [["2026-06-01", "300.00000000"]])
    mockFetchOhlcv.mockRejectedValue(new UpstreamError("http://cachest/ohlcv/TSLA", 404))
    const t1 = new Date("2026-07-10T12:00:00Z")
    await getPriceBarSeries(db, "TSLA", "2026-06-01", "2026-07-10", t1)
    const t2 = new Date("2026-07-10T12:30:00Z")
    await getPriceBarSeries(db, "TSLA", "2026-06-01", "2026-07-10", t2)
    expect(mockFetchOhlcv).toHaveBeenCalledTimes(1)
  })

  it("classifies failures: only an upstream 404 earns the hourly breaker", () => {
    expect(isTransientFailure(new UpstreamError("u", 503))).toBe(true)
    expect(isTransientFailure(new UpstreamError("u", 429))).toBe(true)
    expect(isTransientFailure(new UpstreamError("u", 502))).toBe(true)
    expect(isTransientFailure(new UpstreamError("u", 504))).toBe(true)
    expect(isTransientFailure(new Error("fetch failed"))).toBe(true)
    expect(isTransientFailure(new SyntaxError("Unexpected token"))).toBe(true)
    expect(isTransientFailure(new UpstreamError("u", 404))).toBe(false)
    // §72.33 — the cooldown is derived from the persisted CLASSIFICATION, not
    // from the message text. These three used to be strings; passing prose here
    // now yields the transient cooldown, which is the point: the fact is decided
    // once at write time instead of re-parsed at every read.
    expect(cooldownFor("failed_permanent")).toBe(COOLDOWN_MS)
    expect(cooldownFor("no_data")).toBe(COOLDOWN_MS)
    expect(cooldownFor("failed_transient")).toBe(TRANSIENT_COOLDOWN_MS)
    expect(cooldownFor("sanity_failed")).toBe(TRANSIENT_COOLDOWN_MS)
    expect(cooldownFor("HTTP 404 upstream 404 for u")).toBe(TRANSIENT_COOLDOWN_MS)
    expect(cooldownFor(null)).toBe(TRANSIENT_COOLDOWN_MS)
  })

  it("§72.33: a fetched-but-empty symbol is `no_data`, not `ok`", async () => {
    // The bug this closes: `ok` was written whenever the fetch did not throw, so
    // "upstream answered with nothing" was recorded as priced. `hadNewBars` was
    // already computed for the split-boundary check and never consulted here.
    // Nothing is seeded into stooq and upstream returns [] — the symbol has
    // nothing to price with, which is not the same as priced.
    mockFetchOhlcv.mockResolvedValue([])
    await getPriceBarSeries(db, "EMPTY", "2026-06-01", "2026-07-10", new Date("2026-07-10T12:00:00Z"))
    const [meta] = await db.select().from(priceBarMetadata).where(eq(priceBarMetadata.symbol, "EMPTY"))
    expect(meta.fetchStatus).toBe("no_data")
    // …and it earns the hour-long breaker, so the sweep stops re-probing it.
    const later = await getPriceBarSeries(db, "EMPTY", "2026-06-01", "2026-07-10", new Date("2026-07-10T12:30:00Z"))
    expect(later.stale).toBe(true)
    expect(mockFetchOhlcv).toHaveBeenCalledTimes(1)
  })

  it("§72.33: a symbol with stored bars and nothing NEW upstream is still `ok`", async () => {
    // The other half, and the one that would have regressed: `no_data` must mean
    // "nothing to price with", not "nothing new to fetch". A symbol already in
    // `price_bars` is priced, and saying otherwise would be a new false alarm.
    await seedStooq(db, "AMZN2", [["2026-06-01", "180.00000000"]])
    mockFetchOhlcv.mockResolvedValue([])
    await getPriceBarSeries(db, "AMZN2", "2026-06-01", "2026-07-10", new Date("2026-07-10T12:00:00Z"))
    const [meta] = await db.select().from(priceBarMetadata).where(eq(priceBarMetadata.symbol, "AMZN2"))
    expect(meta.fetchStatus).toBe("ok")
    expect(meta.lastError).toBeNull()
  })

  it("bounds and formats last_error", () => {
    expect(describeFailure(new UpstreamError("http://x/y", 503))).toContain("HTTP 503")
    const long = describeFailure(new Error("x".repeat(5000)))
    expect(long.length).toBeLessThanOrEqual(300)
  })

  it("detects a reverse split at the boundary and records a candidate", async () => {
    await seedStooq(db, "RHM", [["2026-01-02", "100.00000000"]]) // last stooq
    // overflow first write shows a 2:1 split price (half)
    await db.execute(sql.raw(`
      INSERT INTO instruments.price_bars (symbol, date, close, source)
      VALUES ('RHM', '2026-01-03', 50.00000000, 'openst');
    `))
    await checkSplitBoundary(db, "RHM", "RHM.US")
    const candidates = await db.execute(sql`
      select suggested_factor, suggested_ratio from instruments.split_candidates where symbol = 'RHM'
    `)
    expect(Number(candidates.rows[0]?.suggested_factor)).toBeCloseTo(0.5, 4)
  })

  it("does not record a candidate when the boundary is continuous", async () => {
    await seedStooq(db, "ORCL", [["2026-01-02", "100.00000000"]])
    await db.execute(sql.raw(`
      INSERT INTO instruments.price_bars (symbol, date, close, source)
      VALUES ('ORCL', '2026-01-03', 101.00000000, 'openst');
    `))
    await checkSplitBoundary(db, "ORCL", "ORCL.US")
    const rows = await db.execute(sql`
      select count(*)::int as n from instruments.split_candidates where symbol = 'ORCL'
    `)
    expect(rows.rows[0].n).toBe(0)
  })
})

describe("backgroundUpsertBars (H4)", () => {
  let db: DB
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]

  beforeAll(async () => {
    const t = await createTestDb()
    db = t.db
    client = t.client
    for (const stmt of LOCAL_PRICE_BARS_SETUP_SQL) {
      await db.execute(sql.raw(stmt))
    }
  })

  afterAll(async () => {
    await client.close()
  })

  it("persists daily close bars into price_bars from an OHLCV response", async () => {
    backgroundUpsertBars(db, "TSLA", [
      { date: "2026-08-01", close: 210.5 },
      { date: "2026-08-04", close: 215.0 },
    ])
    // give the async write a tick to complete
    await new Promise((r) => setTimeout(r, 50))
    const result = await db.execute(sql`
      select date, close from instruments.price_bars
      where symbol = 'TSLA' order by date
    `)
    const rows = (result.rows ?? result) as Array<{ date: string; close: string }>
    expect(rows.map((r) => [r.date, Number(r.close)])).toEqual([
      ["2026-08-01", 210.5],
      ["2026-08-04", 215.0],
    ])
  })

  it("is idempotent — duplicate rows update close in place", async () => {
    backgroundUpsertBars(db, "TSLA", [{ date: "2026-08-01", close: 211.0 }])
    await new Promise((r) => setTimeout(r, 50))
    const result = await db.execute(sql`
      select close from instruments.price_bars
      where symbol = 'TSLA' and date = '2026-08-01'
    `)
    const rows = (result.rows ?? result) as Array<{ close: string }>
    expect(Number(rows[0]?.close)).toBe(211.0)
  })

  it("silently skips rows with invalid dates or closes", async () => {
    // should not throw
    backgroundUpsertBars(db, "TSLA", [
      { date: "bad-date", close: 100 },
      { date: "2026-08-05", close: NaN },
    ])
    await new Promise((r) => setTimeout(r, 50))
    const result = await db.execute(sql`
      select count(*)::int as n from instruments.price_bars where symbol = 'TSLA'
    `)
    const rows = (result.rows ?? result) as Array<{ n: number }>
    // still only the 2 rows from first test (+ idempotent update), no new rows
    expect(rows[0]?.n).toBe(2)
  })
})

describe("stooqTickerFor (H9)", () => {
  it("appends .US to a bare US symbol", () => {
    expect(stooqTickerFor("AAPL")).toBe("AAPL.US")
  })
  it("strips existing suffix and re-appends .US", () => {
    // non-US symbols routed through stooq US table still get .US for overflow fetch
    expect(stooqTickerFor("AAPL.US")).toBe("AAPL.US")
  })
  it("lowercases input before formatting", () => {
    expect(stooqTickerFor("msft")).toBe("MSFT.US")
  })
})

describe("ohlcvToClose (H9)", () => {
  it("converts a valid OHLCV row to a close bar", () => {
    expect(ohlcvToClose({ date: "2026-07-10", close: 123.456 })).toEqual({
      date: "2026-07-10",
      close: "123.45600000",
    })
  })
  it("uses index field as date fallback", () => {
    const result = ohlcvToClose({ index: "2026-07-10T00:00:00Z", close: 50 })
    expect(result?.date).toBe("2026-07-10")
  })
  it("returns null for a bad date", () => {
    expect(ohlcvToClose({ date: "not-a-date", close: 100 })).toBeNull()
  })
  it("returns null for NaN close", () => {
    expect(ohlcvToClose({ date: "2026-07-10", close: "abc" })).toBeNull()
  })
})

describe("matchSplitFactor (H9)", () => {
  it("recognises clean 2:1 split (price halved, ratio=0.5)", () => {
    expect(matchSplitFactor(0.5)).toBeCloseTo(0.5, 4)
  })
  it("recognises clean 4:1 split (ratio=0.25)", () => {
    expect(matchSplitFactor(0.25)).toBeCloseTo(0.25, 4)
  })
  it("recognises reverse 1:2 split (ratio=2)", () => {
    expect(matchSplitFactor(2)).toBeCloseTo(2, 4)
  })
  it("returns null for an ambiguous ratio", () => {
    expect(matchSplitFactor(0.6)).toBeNull()
  })
  it("returns null for a continuous price (ratio near 1)", () => {
    expect(matchSplitFactor(1.02)).toBeNull()
  })
  it("uses the wider boundary margin when one is given (#85)", () => {
    // 0.48 is a 2:1 split with 4% price drift: outside the 3% default (the
    // §63.5 write guard keeps its tight margin), inside the 5% boundary margin.
    expect(matchSplitFactor(0.48)).toBeNull()
    expect(matchSplitFactor(0.48, 0.05)).toBeCloseTo(0.5, 4)
  })
})

describe("checkSplitBoundary — only clean, adjacent splits are signals (#85)", () => {
  let db: DB
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]

  beforeAll(async () => {
    const t = await createTestDb()
    db = t.db
    client = t.client
    for (const stmt of LOCAL_PRICE_BARS_SETUP_SQL) {
      await db.execute(sql.raw(stmt))
    }
  })
  afterAll(async () => { await client.close() })

  it("does not record a candidate for an ambiguous ratio", async () => {
    // ratio = 55 / 100 = 0.55 — no clean split factor within the margin.
    // Before #85 this was staged with suggested_factor=NULL ("niejednoznaczne")
    // and flooded the review queue; ambiguous ratios are not signals at all.
    await db.execute(sql.raw(`
      INSERT INTO instruments.stooq_daily_us (ticker, period, date, close)
      VALUES ('AMB.US', 'd', '2026-01-10', 100.00000000);
    `))
    await db.execute(sql.raw(`
      INSERT INTO instruments.price_bars (symbol, date, close, source)
      VALUES ('AMB', '2026-01-11', 55.00000000, 'openst');
    `))
    await checkSplitBoundary(db, "AMB", "AMB.US")
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM instruments.split_candidates WHERE symbol = 'AMB'
    `)
    const r = (rows.rows ?? rows) as Array<{ n: number }>
    expect(r[0].n).toBe(0)
  })

  it("does not record a candidate when ratio is within 0.85–1.15", async () => {
    await db.execute(sql.raw(`
      INSERT INTO instruments.stooq_daily_us (ticker, period, date, close)
      VALUES ('CONT.US', 'd', '2026-01-10', 100.00000000);
    `))
    await db.execute(sql.raw(`
      INSERT INTO instruments.price_bars (symbol, date, close, source)
      VALUES ('CONT', '2026-01-11', 103.00000000, 'openst');
    `))
    await checkSplitBoundary(db, "CONT", "CONT.US")
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM instruments.split_candidates WHERE symbol = 'CONT'
    `)
    const r = (rows.rows ?? rows) as Array<{ n: number }>
    expect(r[0].n).toBe(0)
  })

  it("does not record when the compared bars are not adjacent", async () => {
    // The overflow series can start decades before the stooq import ends
    // (prod: first overflow 1988 vs last stooq 2026). A ratio across that gap
    // is noise even when it matches a factor — 10/100 = 0.1 "matches" 1:10,
    // but nothing split between 1998 and 2026 (the CAST.ST false positive).
    await db.execute(sql.raw(`
      INSERT INTO instruments.stooq_daily_us (ticker, period, date, close)
      VALUES ('FAR.US', 'd', '2026-09-01', 100.00000000);
    `))
    await db.execute(sql.raw(`
      INSERT INTO instruments.price_bars (symbol, date, close, source)
      VALUES ('FAR', '1998-01-02', 10.00000000, 'openst');
    `))
    await checkSplitBoundary(db, "FAR", "FAR.US")
    const rows = await db.execute(sql`
      SELECT count(*)::int AS n FROM instruments.split_candidates WHERE symbol = 'FAR'
    `)
    const r = (rows.rows ?? rows) as Array<{ n: number }>
    expect(r[0].n).toBe(0)
  })

  it("records a candidate inside the drift margin (0.48 ≈ 2:1 with 4% drift)", async () => {
    // The last stooq bar can be days old; a 2:1 split with a few percent of
    // price drift between the bars must still be detected (#85 margin).
    await db.execute(sql.raw(`
      INSERT INTO instruments.stooq_daily_us (ticker, period, date, close)
      VALUES ('MARG.US', 'd', '2026-01-10', 100.00000000);
    `))
    await db.execute(sql.raw(`
      INSERT INTO instruments.price_bars (symbol, date, close, source)
      VALUES ('MARG', '2026-01-12', 48.00000000, 'openst');
    `))
    await checkSplitBoundary(db, "MARG", "MARG.US")
    const rows = await db.execute(sql`
      SELECT suggested_factor FROM instruments.split_candidates WHERE symbol = 'MARG'
    `)
    const r = (rows.rows ?? rows) as Array<{ suggested_factor: string }>
    expect(r).toHaveLength(1)
    expect(Number(r[0].suggested_factor)).toBeCloseTo(0.5, 4)
  })
})

describe("getPriceBarSeries — carry-forward (H9)", () => {
  let db: DB
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]

  beforeAll(async () => {
    const t = await createTestDb()
    db = t.db
    client = t.client
    for (const stmt of LOCAL_PRICE_BARS_SETUP_SQL) {
      await db.execute(sql.raw(stmt))
    }
    // Seed CARRY: stooq has Mon + Thu; Tue/Wed are gaps
    await db.execute(sql.raw(`
      INSERT INTO instruments.stooq_daily_us (ticker, period, date, close) VALUES
        ('CARRY.US', 'd', '2026-07-06', 100.00000000),
        ('CARRY.US', 'd', '2026-07-09', 105.00000000);
    `))
  })
  afterAll(async () => { await client.close() })

  it("returns only trading days (no carry-forward in the view — gaps are real gaps)", async () => {
    // The view returns only rows that exist — carry-forward is the consumer's job.
    // This test verifies the view doesn't invent rows for missing dates.
    const rows = await queryView(db, "CARRY", "2026-07-06", "2026-07-09")
    expect(rows.map((r) => r.date)).toEqual(["2026-07-06", "2026-07-09"])
    // No invented rows for Jul 7/8
    expect(rows).toHaveLength(2)
  })
})

describe("D81 — asset-class routing in price-bars", () => {
  let db: DB
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]

  const ref = (ticker: string, assetType: string, exchange = "WSE") =>
    db.insert(tickerReference).values({
      listingKey: `${exchange}::${ticker}`,
      ticker,
      exchange,
      name: ticker,
      assetType,
    })

  beforeAll(async () => {
    const t = await createTestDb()
    db = t.db
    client = t.client
    for (const stmt of LOCAL_PRICE_BARS_SETUP_SQL) {
      await db.execute(sql.raw(stmt))
    }
  })
  afterAll(async () => {
    await client.close()
  })
  afterEach(() => {
    vi.clearAllMocks()
  })

  it("normalizeAssetType maps stored asset types to the routing set", () => {
    expect(normalizeAssetType("Stock")).toBe("stock")
    expect(normalizeAssetType("ETF")).toBe("etf")
    expect(normalizeAssetType("CRYPTO")).toBe("crypto")
    expect(normalizeAssetType("BOND")).toBe("bond")
    expect(normalizeAssetType("corp_bond")).toBe("corp_bond")
    expect(normalizeAssetType("corporate bond")).toBe("corp_bond")
    expect(normalizeAssetType(null)).toBe("stock")
    expect(normalizeAssetType("")).toBe("stock")
    expect(normalizeAssetType("something-else")).toBe("stock")
  })

  it("upstreamFor routes crypto to the crypto OHLCV pair", async () => {
    mockFetchCryptoOhlcv.mockResolvedValue([])
    await upstreamFor("crypto", "BTC-USD", "2026-01-01", "2026-01-31")
    expect(mockFetchCryptoOhlcv).toHaveBeenCalledWith("BTC-USD", "2026-01-01", "2026-01-31")
    expect(mockFetchOhlcv).not.toHaveBeenCalled()
    expect(mockFetchBondOhlcv).not.toHaveBeenCalled()
  })

  it("upstreamFor routes bond to the fixedincome OHLCV (venue-free symbol)", async () => {
    mockFetchBondOhlcv.mockResolvedValue([])
    await upstreamFor("bond", "ROD1033.WA", "2026-01-01", "2026-01-31")
    expect(mockFetchBondOhlcv).toHaveBeenCalledWith("ROD1033", "2026-01-01", "2026-01-31")
    expect(mockFetchOhlcv).not.toHaveBeenCalled()
  })

  it("upstreamFor routes corp_bond and fund through the equity OHLCV path", async () => {
    mockFetchOhlcv.mockResolvedValue([])
    await upstreamFor("corp_bond", "BST0327.WA", "2026-01-01", "2026-01-31")
    expect(mockFetchOhlcv).toHaveBeenCalledWith("BST0327.WA", "2026-01-01", "2026-01-31")
    vi.clearAllMocks()
    await upstreamFor("fund", "NNEP25.TFI", "2026-01-01", "2026-01-31")
    expect(mockFetchOhlcv).toHaveBeenCalledWith("NNEP25.TFI", "2026-01-01", "2026-01-31")
  })

  // --- fund categories vs .TFI funds (plan §72.39 step 2, §78 step 5) -------
  //
  // Same asset class, two sources, and the discriminator is the `tier` argument
  // rather than the symbol: §78 moved it out of a hardcoded code list and into
  // `ticker_reference.exchange`, so `upstreamFor` stays pure.

  it("upstreamFor sends a .TFI fund to the existing biznesradar route", async () => {
    mockFetchOhlcv.mockResolvedValue([])
    for (const tfi of ["INGAKC.TFI", "INGOBL.TFI", "NNEP25.TFI", "NNEP30.TFI", "NNEP60.TFI", "NNEP65.TFI"]) {
      vi.clearAllMocks()
      await upstreamFor("fund", tfi, "2026-01-01", "2026-01-31")
      expect(mockFetchOhlcv, tfi).toHaveBeenCalledWith(tfi, "2026-01-01", "2026-01-31")
      expect(mockFetchFundCategoryHistory, tfi).not.toHaveBeenCalled()
    }
  })

  it("upstreamFor defaults a fund to the standard route with no tier given", async () => {
    // The default matters: an omitted tier must not divert a working .TFI fund.
    mockFetchOhlcv.mockResolvedValue([])
    await upstreamFor("fund", "NNEP65.TFI", "2026-01-01", "2026-01-31")
    expect(mockFetchOhlcv).toHaveBeenCalled()
    expect(mockFetchFundCategoryHistory).not.toHaveBeenCalled()
  })

  it("upstreamFor sends tier=fund_category to the analizy.pl route", async () => {
    mockFetchFundCategoryHistory.mockResolvedValue([])
    for (const code of ["ING01W", "ING01", "ING04", "ING81", "ING92"]) {
      vi.clearAllMocks()
      await upstreamFor("fund", code, "2026-01-01", "2026-01-31", "fund_category")
      expect(mockFetchFundCategoryHistory, code).toHaveBeenCalledWith(code, "2026-01-01", "2026-01-31")
      expect(mockFetchOhlcv, code).not.toHaveBeenCalled()
    }
  })

  it("a category code on the STANDARD tier goes to biznesradar, not the category route", async () => {
    // Belt and braces: the tier decides, so a stale catalogue row cannot push a
    // code onto a source that does not serve it.
    mockFetchOhlcv.mockResolvedValue([])
    await upstreamFor("fund", "ING01W", "2026-01-01", "2026-01-31", "standard")
    expect(mockFetchOhlcv).toHaveBeenCalled()
    expect(mockFetchFundCategoryHistory).not.toHaveBeenCalled()
  })

  it("upstreamFor never diverts a corp bond, whose codes are dotless like a category", async () => {
    // All 941 corp_bond rows in PROD ticker_reference are dotless (ABE0227), so a
    // shape-based recogniser would capture every one of them.
    mockFetchOhlcv.mockResolvedValue([])
    for (const bond of ["BST0327.WA", "ABE0227"]) {
      vi.clearAllMocks()
      await upstreamFor("corp_bond", bond, "2026-01-01", "2026-01-31", "fund_category")
      expect(mockFetchOhlcv, bond).toHaveBeenCalled()
      expect(mockFetchFundCategoryHistory, bond).not.toHaveBeenCalled()
    }
  })

  it("upstreamFor ignores the tier for every non-fund asset class", async () => {
    // A mislabelled row must not move a crypto pair or a bond onto the fund feed.
    mockFetchCryptoOhlcv.mockResolvedValue([])
    mockFetchBondOhlcv.mockResolvedValue([])
    mockFetchOhlcv.mockResolvedValue([])
    await upstreamFor("crypto", "BTC-USD", "2026-01-01", "2026-01-31", "fund_category")
    expect(mockFetchCryptoOhlcv).toHaveBeenCalled()
    await upstreamFor("bond", "ROD1033", "2026-01-01", "2026-01-31", "fund_category")
    expect(mockFetchBondOhlcv).toHaveBeenCalled()
    await upstreamFor("stock", "AAPL", "2026-01-01", "2026-01-31", "fund_category")
    expect(mockFetchOhlcv).toHaveBeenCalledWith("AAPL", "2026-01-01", "2026-01-31")
    expect(mockFetchFundCategoryHistory).not.toHaveBeenCalled()
  })

  it("upstreamFor routes stock/etf through the equity OHLCV path (.US stripped)", async () => {
    mockFetchOhlcv.mockResolvedValue([])
    await upstreamFor("stock", "AAPL", "2026-01-01", "2026-01-31")
    expect(mockFetchOhlcv).toHaveBeenCalledWith("AAPL", "2026-01-01", "2026-01-31")
    vi.clearAllMocks()
    await upstreamFor("etf", "AAPL.US", "2026-01-01", "2026-01-31")
    expect(mockFetchOhlcv).toHaveBeenCalledWith("AAPL", "2026-01-01", "2026-01-31")
  })

  it("lookupAssetType resolves the bare ticker (venue-qualified input) from the reference table", async () => {
    await ref("LBST001", "corp_bond")
    expect(await lookupAssetType(db, "LBST001")).toBe("corp_bond")
    expect(await lookupAssetType(db, "lbst001.wa")).toBe("corp_bond")
    expect(await lookupAssetType(db, "ZZZ9999")).toBeNull()
  })

  it("getPriceBarSeries fetches a crypto series via crypto/ohlcv (stooq skipped, no split check)", async () => {
    await ref("BTC-USD", "CRYPTO", "CCC")
    mockFetchCryptoOhlcv.mockResolvedValue([
      { date: "2026-07-08", close: 60000 },
      { date: "2026-07-09", close: 61500 },
    ])
    const now = new Date("2026-07-10T00:00:00Z")
    const res = await getPriceBarSeries(db, "BTC-USD", "2026-07-01", "2026-07-10", now)
    expect(res.stale).toBe(false)
    expect(res.closes).toEqual([60000, 61500])
    // §36 — crypto pair currency resolved from the pair form
    expect(res.currency).toBe("USD")
    expect(mockFetchCryptoOhlcv).toHaveBeenCalledTimes(1)
    expect(mockFetchOhlcv).not.toHaveBeenCalled()
    // crypto bars persisted to overflow under the system symbol
    const persisted = await db.execute(sql`
      select date, close from instruments.price_bars where symbol = 'BTC-USD' order by date
    `)
    expect((persisted.rows as Array<{ date: string }>).map((r) => r.date)).toEqual([
      "2026-07-08",
      "2026-07-09",
    ])
  })

  it("getPriceBarSeries fetches a bond series via fixedincome/ohlcv (venue-free)", async () => {
    await ref("ROD1033", "BOND")
    mockFetchBondOhlcv.mockResolvedValue([{ date: "2026-07-09", close: 104.2 }])
    const now = new Date("2026-07-10T00:00:00Z")
    const res = await getPriceBarSeries(db, "ROD1033", "2026-07-01", "2026-07-10", now)
    expect(res.stale).toBe(false)
    expect(res.closes).toEqual([104.2])
    // §36 — savings bonds are priced in PLN
    expect(res.currency).toBe("PLN")
    expect(mockFetchBondOhlcv).toHaveBeenCalledWith("ROD1033", expect.any(String), expect.any(String))
    expect(mockFetchOhlcv).not.toHaveBeenCalled()
  })

  it("getPriceBarSeries fetches a corp_bond series via the equity ohlcv path (no stooq split check)", async () => {
    await ref("LBST201", "corp_bond")
    mockFetchOhlcv.mockResolvedValue([{ date: "2026-07-09", close: 101.5 }])
    const now = new Date("2026-07-10T00:00:00Z")
    const res = await getPriceBarSeries(db, "LBST201", "2026-07-01", "2026-07-10", now)
    expect(res.stale).toBe(false)
    expect(res.closes).toEqual([101.5])
    // §36 — Catalyst corp bonds are priced in PLN
    expect(res.currency).toBe("PLN")
    // corp_bond must NOT consult stooq or record a split candidate
    const candidates = await db.execute(sql`
      select count(*)::int as n from instruments.split_candidates where symbol = 'LBST201'
    `)
    expect(candidates.rows[0].n).toBe(0)
    expect(mockFetchOhlcv).toHaveBeenCalledWith("LBST201", expect.any(String), expect.any(String))
  })

  it("getPriceBarSeries keeps the stooq split-boundary path for a listed stock", async () => {
    await ref("MSFT", "Stock", "NASDAQ")
    mockFetchOhlcv.mockResolvedValue([{ date: "2026-07-09", close: 412 }])
    const now = new Date("2026-07-10T00:00:00Z")
    const res = await getPriceBarSeries(db, "MSFT", "2026-07-01", "2026-07-10", now)
    expect(res.stale).toBe(false)
    expect(res.closes).toEqual([412])
    expect(mockFetchOhlcv).toHaveBeenCalledWith("MSFT", expect.any(String), expect.any(String))
  })

  it("getPriceBarSeries falls back to stock when the symbol is unlisted (regression)", async () => {
    // no ticker_reference row for PLXQ → equity path unchanged
    mockFetchOhlcv.mockResolvedValue([{ date: "2026-07-09", close: 999 }])
    const now = new Date("2026-07-10T00:00:00Z")
    const res = await getPriceBarSeries(db, "PLXQ", "2026-07-01", "2026-07-10", now)
    expect(res.stale).toBe(false)
    expect(res.closes).toEqual([999])
    expect(mockFetchOhlcv).toHaveBeenCalledWith("PLXQ", expect.any(String), expect.any(String))
    expect(mockFetchCryptoOhlcv).not.toHaveBeenCalled()
    expect(mockFetchBondOhlcv).not.toHaveBeenCalled()
  })
})

describe("classifyJump — the §63.5 extreme-jump guard", () => {
  it("passes an ordinary move through untouched", () => {
    expect(classifyJump(100, 101.5)).toBeNull()
    expect(classifyJump(100, 94)).toBeNull()
    expect(classifyJump(100, 250)).toBeNull() // +150% is a real, if wild, day
  })

  it("flags the 100x pence overflow that valued a portfolio at 4.5M", () => {
    const jump = classifyJump(8.2, 820)
    expect(jump).not.toBeNull()
    expect(jump!.ratio).toBeCloseTo(100, 4)
    expect(jump!.splitFactor).toBeNull()
  })

  it("flags a 10x DROP as well as a 10x rise", () => {
    // 100 -> 10 is exactly the boundary, so it must be flagged…
    expect(classifyJump(100, 10)?.ratio).toBeCloseTo(0.1, 6)
    // …and so must 100 -> 8, which is 0.08x.
    expect(classifyJump(100, 8)?.ratio).toBeCloseTo(0.08, 6)
  })

  it("classifies a known split factor as a split, not a defect", () => {
    // 100 -> 1000 is a 10:1 REVERSE split; 100 -> 10 is a 1:10 forward split.
    expect(classifyJump(100, 1000)!.splitFactor).toBe(10)
    expect(classifyJump(100, 10)!.splitFactor).toBe(0.1)
    // A 1:4 split is a 4x move, INSIDE the guard's band — the guard never sees
    // it, which is the point of setting the threshold at 10x rather than 2x.
    expect(classifyJump(400, 100)).toBeNull()
  })

  it("has no opinion without a previous close to compare against", () => {
    expect(classifyJump(null, 820)).toBeNull()
    expect(classifyJump(undefined, 820)).toBeNull()
    expect(classifyJump(0, 820)).toBeNull()
    expect(classifyJump(-5, 820)).toBeNull()
    expect(classifyJump(NaN, 820)).toBeNull()
  })

  it("has no opinion about a non-positive incoming close", () => {
    expect(classifyJump(100, 0)).toBeNull()
    expect(classifyJump(100, -1)).toBeNull()
  })
})

describe("upsertOverflowBars — refuses an impossible bar instead of writing it (§63.5)", () => {
  let db: DB
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]

  beforeAll(async () => {
    const t = await createTestDb()
    db = t.db
    client = t.client
    for (const stmt of LOCAL_PRICE_BARS_SETUP_SQL) {
      await db.execute(sql.raw(stmt))
    }
  })

  afterAll(async () => {
    await client.close()
  })

  const rowsOf = <T>(r: { rows?: T[] } | T[]): T[] => (Array.isArray(r) ? r : (r.rows ?? []))

  it("writes a plausible series and reports the count", async () => {
    const report = await upsertOverflowBars(db, "GUARD1", [
      { date: "2026-01-02", close: "100.00000000" },
      { date: "2026-01-03", close: "101.50000000" },
    ])
    expect(report).toEqual({ written: 2, rejected: [], reverted: [], healed: [] })
    const rows = await db.execute(sql`select close from instruments.price_bars where symbol = 'GUARD1' order by date`)
    expect(rowsOf<{ close: string }>(rows).map((r) => r.close)).toEqual(["100.00000000", "101.50000000"])
  })

  it("refuses the 100x bar, keeps the good ones, and says so", async () => {
    await upsertOverflowBars(db, "GUARD2", [{ date: "2026-01-02", close: "8.20000000" }])
    const report = await upsertOverflowBars(db, "GUARD2", [
      { date: "2026-01-03", close: "820.00000000" }, // the §63.5 defect
      { date: "2026-01-04", close: "8.40000000" },
    ])
    expect(report.written).toBe(1)
    expect(report.rejected).toHaveLength(1)
    expect(report.rejected[0]).toMatchObject({ date: "2026-01-03", prevClose: 8.2, splitFactor: null })
    expect(report.rejected[0].ratio).toBeCloseTo(100, 4)

    // The bad bar is NOT in the table. A refused bar is a gap, which the
    // existing gap detection reports; a written one is a 100x valuation.
    const rows = rowsOf<{ date: string; close: string }>(
      await db.execute(sql`select date, close from instruments.price_bars where symbol = 'GUARD2' order by date`),
    )
    expect(rows.map((r) => r.close)).toEqual(["8.20000000", "8.40000000"])
  })

  it("lets a real split through — the guard must not eat corporate actions", async () => {
    await upsertOverflowBars(db, "GUARD3", [{ date: "2026-01-02", close: "100.00000000" }])
    // 1:10 forward split. Written, and NOT reported as a defect — refusing it
    // would delete real history, which is a worse failure than the one the
    // guard exists to prevent.
    const report = await upsertOverflowBars(db, "GUARD3", [{ date: "2026-01-05", close: "10.00000000" }])
    expect(report.written).toBe(1)
    expect(report.rejected).toEqual([])
    const rows = rowsOf<{ close: string }>(
      await db.execute(sql`select close from instruments.price_bars where symbol = 'GUARD3' order by date`),
    )
    expect(rows.map((r) => r.close)).toEqual(["100.00000000", "10.00000000"])
  })

  it("has no opinion on the first write for a symbol", async () => {
    const report = await upsertOverflowBars(db, "GUARD4", [{ date: "2026-01-02", close: "820.00000000" }])
    expect(report).toEqual({ written: 1, rejected: [], reverted: [], healed: [] })
  })
})

describe("§102 — the provider-declared currency is the series label", () => {
  let db: DB
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]

  const ref = (ticker: string, exchange: string, countryCode: string, assetType = "Stock") =>
    db.insert(tickerReference).values({
      listingKey: `${exchange}::${ticker}`,
      ticker,
      exchange,
      countryCode,
      name: ticker,
      assetType,
    })

  beforeAll(async () => {
    const t = await createTestDb()
    db = t.db
    client = t.client
    for (const stmt of LOCAL_PRICE_BARS_SETUP_SQL) {
      await db.execute(sql.raw(stmt))
    }
  })

  afterAll(async () => {
    await client.close()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it("the quote currency outranks a disagreeing venue guess (MFC: USD bars, TSX row implies CAD)", async () => {
    // The §102 defect: the bar is the provider's USD number, but the local
    // resolver answers CAD from the TSX listing. The label was CAD, so every
    // consumer converted a correct number into a wrong one.
    await ref("MFC", "TSX", "CA")
    expect(await resolveInstrumentCurrency(db, "MFC")).toBe("CAD") // precondition
    mockFetchQuote.mockResolvedValue({ currency: "USD" })
    await seedStooq(db, "MFC", [["2026-07-09", "17.290000000000000"]])
    const res = await getPriceBarSeries(db, "MFC", "2026-07-01", "2026-07-10", new Date("2026-07-10T00:00:00Z"))
    expect(res.baseCurrency).toBe("USD")
    expect(res.currency).toBe("USD")
    expect(res.closes).toEqual([17.29])
  })

  it("the local resolver still decides when the provider is silent", async () => {
    await ref("CANCO", "TSX", "CA")
    mockFetchQuote.mockResolvedValue({}) // answered, no currency declared
    await seedStooq(db, "CANCO", [["2026-07-09", "10.000000000000000"]])
    const res = await getPriceBarSeries(db, "CANCO", "2026-07-01", "2026-07-10", new Date("2026-07-10T00:00:00Z"))
    expect(res.baseCurrency).toBe("CAD")
    expect(res.currency).toBe("CAD")
  })

  it("a quote 404 falls through to the caller's declared base", async () => {
    // Unlisted, no quote — both sources silent, so the §63.10.5 caller
    // declaration (the currency the position already knows) is honoured.
    mockFetchQuote.mockRejectedValue(new UpstreamError("http://cachest/equity/quote/MYST", 404))
    await seedStooq(db, "MYST", [["2026-07-09", "5.000000000000000"]])
    const res = await getPriceBarSeries(db, "MYST", "2026-07-01", "2026-07-10", new Date("2026-07-10T00:00:00Z"), {
      baseCcy: "PLN",
    })
    expect(res.baseCurrency).toBe("PLN")
    expect(res.currency).toBe("PLN")
  })

  it("normalizes the pence declaration GBp to the ISO code GBP (DCC.L)", async () => {
    await ref("DCC.L", "LSE", "GB")
    mockFetchQuote.mockResolvedValue({ currency: "GBp" })
    await seedStooq(db, "DCC.L", [["2026-07-09", "0.800000000000000"]])
    const res = await getPriceBarSeries(db, "DCC.L", "2026-07-01", "2026-07-10", new Date("2026-07-10T00:00:00Z"))
    expect(res.baseCurrency).toBe("GBP")
    expect(res.currency).toBe("GBP")
  })

  it("a USD-denominated LSE line keeps the venue's GBP guess out of the label (IUFS.L)", async () => {
    // The audit's representative LSE case: suffix L implies GBP, but the
    // provider serves the series in USD, so the label is USD.
    await ref("IUFS.L", "LSE", "GB")
    expect(await resolveInstrumentCurrency(db, "IUFS.L")).toBe("GBP") // precondition
    mockFetchQuote.mockResolvedValue({ currency: "USD" })
    await seedStooq(db, "IUFS.L", [["2026-07-09", "16.010000000000000"]])
    const res = await getPriceBarSeries(db, "IUFS.L", "2026-07-01", "2026-07-10", new Date("2026-07-10T00:00:00Z"))
    expect(res.baseCurrency).toBe("USD")
    expect(res.currency).toBe("USD")
  })

  it("agrees with the venue for a single-currency listing (CHF, EUR, PLN)", async () => {
    // Where provider and venue coincide the label is simply that currency —
    // the override must not disturb the classes that were already right.
    const cases: Array<[string, string, string]> = [
      ["NOSY", "SIX", "CHF"],
      ["VIV", "EPA", "EUR"],
      ["PKN", "WSE", "PLN"],
    ]
    for (const [ticker, exchange, ccy] of cases) {
      await ref(ticker, exchange, ccy === "CHF" ? "CH" : ccy === "EUR" ? "FR" : "PL")
      mockFetchQuote.mockResolvedValue({ currency: ccy })
      await seedStooq(db, ticker, [["2026-07-09", "42.000000000000000"]])
      const res = await getPriceBarSeries(db, ticker, "2026-07-01", "2026-07-10", new Date("2026-07-10T00:00:00Z"))
      expect(res.baseCurrency, ticker).toBe(ccy)
      expect(res.currency, ticker).toBe(ccy)
    }
  })

  it("seriesBaseCurrency reports the provenance of the label", async () => {
    await ref("SRC1", "TSX", "CA")
    mockFetchQuote.mockResolvedValue({ currency: "USD" })
    expect(await seriesBaseCurrency(db, "SRC1")).toEqual({ currency: "USD", currencySource: "provider" })
    mockFetchQuote.mockResolvedValue({})
    expect(await seriesBaseCurrency(db, "SRC1")).toEqual({ currency: "CAD", currencySource: "estimated" })
    mockFetchQuote.mockRejectedValue(new UpstreamError("http://cachest/equity/quote/NOPE", 404))
    expect(await seriesBaseCurrency(db, "NOPE")).toEqual({ currency: null, currencySource: "unknown" })
  })
})

describe("isRevertingExcursion — a bar quoted in another currency for one day (#81)", () => {
  it("flags the three 2025-10-24 bars", () => {
    // ETFSP500.WA, XMBR.DE, XDEW.MI: away from the last close, back at it on the next bar.
    expect(isRevertingExcursion(252.6, 60.3129, 257.8, 0.12)).toBe(true)
    expect(isRevertingExcursion(46.105, 53.7774, 46.69, 0.12)).toBe(true)
    expect(isRevertingExcursion(90.2, 105.364, 90.81, 0.12)).toBe(true)
  })

  it("leaves a real move alone: a gap that stays, and a move that is small", () => {
    expect(isRevertingExcursion(100, 112, 113, 0.12)).toBe(false) // stays up
    expect(isRevertingExcursion(100, 112, 121, 0.12)).toBe(false) // keeps going
    expect(isRevertingExcursion(100, 104, 100.5, 0.12)).toBe(false) // under the threshold
    expect(isRevertingExcursion(100, 70, 85, 0.12)).toBe(false) // only half-way back
    // SMH.L 2026-11-20: -11,5 % then +10 %, a real semiconductor day
    expect(isRevertingExcursion(87.24, 77.18, 85.04, 0.12)).toBe(false)
  })

  it("has no opinion without both neighbours", () => {
    expect(isRevertingExcursion(null, 60, 257, 0.12)).toBe(false)
    expect(isRevertingExcursion(252, 60, undefined, 0.12)).toBe(false)
    expect(isRevertingExcursion(252, 60, 0, 0.12)).toBe(false)
  })

  it("is strict for a stock, off for crypto", () => {
    expect(reversionThreshold(normalizeAssetType("ETF"))).toBe(0.12)
    expect(reversionThreshold(normalizeAssetType("fund"))).toBe(0.12)
    expect(reversionThreshold(normalizeAssetType("Stock"))).toBe(0.25)
    expect(reversionThreshold(normalizeAssetType("crypto"))).toBeNull()
    // INTC-style -11 % day that came back the next day is a real move for a stock.
    expect(isRevertingExcursion(111.78, 99.17, 110.27, reversionThreshold("stock") as number)).toBe(false)
  })
})

describe("upsertOverflowBars — holds back a reverting bar (#81)", () => {
  let db: DB
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]

  beforeAll(async () => {
    const t = await createTestDb()
    db = t.db
    client = t.client
    for (const stmt of LOCAL_PRICE_BARS_SETUP_SQL) {
      await db.execute(sql.raw(stmt))
    }
    await db.insert(tickerReference).values({
      listingKey: "WSE::ETFSP500",
      ticker: "ETFSP500.WA",
      exchange: "WSE",
      name: "ETFSP500",
      assetType: "ETF",
    })
  })

  afterAll(async () => {
    await client.close()
  })

  const closes = async (symbol: string) =>
    (
      (await db.execute(sql`select date, close from instruments.price_bars where symbol = ${symbol} order by date`)) as unknown as {
        rows: Array<{ date: string; close: string }>
      }
    ).rows.map((r) => [r.date, Number(r.close)])

  it("does not write the bar in the middle of a batch, and keeps its neighbours", async () => {
    const report = await upsertOverflowBars(db, "ETFSP500.WA", [
      { date: "2025-10-22", close: "253.30000000" },
      { date: "2025-10-23", close: "252.60000000" },
      { date: "2025-10-24", close: "60.31290000" },
      { date: "2025-10-27", close: "257.80000000" },
    ])
    expect(report.written).toBe(3)
    expect(report.reverted).toEqual([{ date: "2025-10-24", prevClose: 252.6, close: 60.3129, nextClose: 257.8 }])
    expect(await closes("ETFSP500.WA")).toEqual([
      ["2025-10-22", 253.3],
      ["2025-10-23", 252.6],
      ["2025-10-27", 257.8],
    ])
  })

  it("removes an already-stored bar once the next bar shows it reverted", async () => {
    // The bar arrives alone (nothing after it to judge it by) and is stored.
    await upsertOverflowBars(db, "ETFSP500.WA", [{ date: "2025-11-03", close: "259.00000000" }])
    await upsertOverflowBars(db, "ETFSP500.WA", [{ date: "2025-11-04", close: "61.20000000" }])
    expect((await closes("ETFSP500.WA")).map((r) => r[0])).toContain("2025-11-04")
    const report = await upsertOverflowBars(db, "ETFSP500.WA", [{ date: "2025-11-05", close: "260.10000000" }])
    expect(report.healed).toEqual(["2025-11-04"])
    expect(report.written).toBe(1)
    expect((await closes("ETFSP500.WA")).map((r) => r[0])).not.toContain("2025-11-04")
  })

  it("stores a real gap that stays", async () => {
    const report = await upsertOverflowBars(db, "ETFSP500.WA", [
      { date: "2025-11-06", close: "290.00000000" },
      { date: "2025-11-07", close: "291.00000000" },
    ])
    expect(report.written).toBe(2)
    expect(report.reverted).toEqual([])
  })
})

describe("migration 0013 — removes the three 2025-10-24 wrong-currency bars (#81)", () => {
  it("deletes a bar that still holds the bad close, keeps a corrected one and the neighbours", async () => {
    const t = await createTestDb()
    for (const stmt of LOCAL_PRICE_BARS_SETUP_SQL) await t.db.execute(sql.raw(stmt))
    await t.db.execute(sql`
      insert into instruments.price_bars (symbol, date, close, source) values
        ('ETFSP500.WA', '2025-10-23', 252.6, 'openst'),
        ('ETFSP500.WA', '2025-10-24', 60.3129, 'openst'),
        ('ETFSP500.WA', '2025-10-27', 257.8, 'openst'),
        ('XMBR.DE', '2025-10-24', 53.7774, 'openst'),
        ('XDEW.MI', '2025-10-24', 90.4, 'openst')`)
    const file = readFileSync(new URL("../../drizzle/0013_remove_2025_10_24_wrong_currency_bars.sql", import.meta.url), "utf8")
    for (const stmt of file.split("--> statement-breakpoint")) await t.db.execute(sql.raw(stmt))
    const left = (
      (await t.db.execute(sql`select symbol, date from instruments.price_bars order by symbol, date`)) as unknown as {
        rows: Array<{ symbol: string; date: string }>
      }
    ).rows.map((r) => `${r.symbol} ${r.date}`)
    expect(left).toEqual(["ETFSP500.WA 2025-10-23", "ETFSP500.WA 2025-10-27", "XDEW.MI 2025-10-24"])
    await t.client.close()
  })
})
