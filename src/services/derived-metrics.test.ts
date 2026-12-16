/**
 * #83 — derived dividend metrics: the pure TTM window, the price-store read
 * and the end-to-end derivation against PGlite.
 *
 * The fixtures are the verified ETFBDIVPL.WA case from the issue: 3 paid PLN
 * rows (2026-05-06 0.57, 2026-08-03 2.84, 2026-11-03 3.20) over a 286.60 PLN
 * close → DPS 6.61, yield ≈ 2.3 percent points.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { sql } from "drizzle-orm"
import type { DB } from "../db/index.js"
import * as cachest from "../adapters/cachest.js"

vi.mock("../adapters/cachest.js", () => ({
  UpstreamError: class UpstreamError extends Error {
    constructor(
      public url: string,
      public status: number,
    ) {
      super(`upstream ${status} for ${url}`)
    }
  },
  fetchDividendHistory: vi.fn(),
}))

const mocked = vi.mocked(cachest, true)

import {
  deriveDividendMetrics,
  latestStoredClose,
  ttmCutoff,
  ttmDpsFromRows,
  type TtmDividendRow,
} from "./derived-metrics.js"
import { createTestDb } from "../db/test-db.js"
import { LOCAL_PRICE_BARS_SETUP_SQL } from "../db/price-bars.js"
import { markFetch, upsertDividends } from "./dividends-store.js"
import { priceBars } from "../db/schema.js"

/** Fixed clock for every window assertion in this file. */
const NOW = new Date("2026-12-16T12:00:00Z")
const TODAY = "2026-12-16"

/** The three verified GPW rows, openst shape (no status, no payment_date). */
const GPW_ROWS = [
  { date: "2026-05-06", amount: "0.5700", currency: "PLN" },
  { date: "2026-08-03", amount: "2.8400", currency: "PLN" },
  { date: "2026-11-03", amount: "3.2000", currency: "PLN" },
]

function row(partial: Partial<TtmDividendRow>): TtmDividendRow {
  return { exDate: "2026-08-03", paymentDate: null, amount: "1.00", currency: "PLN", status: "paid", ...partial }
}

describe("ttmDpsFromRows (pure)", () => {
  it("sums the paid rows inside the window and counts them", () => {
    const rows = GPW_ROWS.map((r) => row({ exDate: r.date, amount: r.amount, currency: r.currency }))
    expect(ttmDpsFromRows(rows, TODAY, "PLN")).toEqual({ dps: 6.61, count: 3 })
  })

  it("bounds the window inclusively on both edges (ex-date basis)", () => {
    const inEdge = row({ exDate: ttmCutoff(TODAY) })
    const outEdge = row({ exDate: "2025-12-15" }) // one day past 365d
    expect(ttmCutoff(TODAY)).toBe("2025-12-16")
    expect(ttmDpsFromRows([inEdge], TODAY, "PLN")).toEqual({ dps: 1, count: 1 })
    expect(ttmDpsFromRows([outEdge], TODAY, "PLN")).toEqual({ dps: null, reason: "no_ttm_dividends" })
  })

  it("counts a basis of exactly today and refuses a future one", () => {
    expect(ttmDpsFromRows([row({ exDate: TODAY })], TODAY, "PLN")).toEqual({ dps: 1, count: 1 })
    expect(ttmDpsFromRows([row({ exDate: "2026-12-17" })], TODAY, "PLN")).toEqual({
      dps: null,
      reason: "no_ttm_dividends",
    })
  })

  it("prefers payment_date over the ex-date for the window basis", () => {
    // ex-date inside the window, payment_date one day before the cutoff → the
    // payment date decides and the row is out
    const paidLate = row({ exDate: "2025-12-01", paymentDate: "2025-12-15" })
    expect(ttmDpsFromRows([paidLate], TODAY, "PLN")).toEqual({ dps: null, reason: "no_ttm_dividends" })
    // ex-date after today, payment_date inside → counted on the payment date
    const paidEarly = row({ exDate: "2026-12-20", paymentDate: "2026-12-15" })
    expect(ttmDpsFromRows([paidEarly], TODAY, "PLN")).toEqual({ dps: 1, count: 1 })
  })

  it("never counts forecasts, NULL amounts or non-numeric amounts", () => {
    const rows = [
      row({ status: "confirmed" }),
      row({ status: "predicted", amount: null }),
      row({ amount: null }),
      row({ amount: "  " }),
      row({ amount: "n/a" }),
    ]
    expect(ttmDpsFromRows(rows, TODAY, "PLN")).toEqual({ dps: null, reason: "no_ttm_dividends" })
  })

  it("refuses a currency mismatch instead of summing across currencies", () => {
    const mixed = [row({ currency: "PLN" }), row({ amount: "2.00", currency: "USD" })]
    expect(ttmDpsFromRows(mixed, TODAY, "PLN")).toEqual({ dps: null, reason: "currency_mismatch" })
  })

  it("refuses a silent row currency and an unknown price currency", () => {
    expect(ttmDpsFromRows([row({ currency: null })], TODAY, "PLN")).toEqual({
      dps: null,
      reason: "currency_mismatch",
    })
    expect(ttmDpsFromRows([row({ currency: "PLN" })], TODAY, null)).toEqual({
      dps: null,
      reason: "currency_mismatch",
    })
  })

  it("matches currency case-insensitively and trims", () => {
    expect(ttmDpsFromRows([row({ currency: " pln " })], TODAY, "PLN")).toEqual({ dps: 1, count: 1 })
  })

  it("refuses when nothing paid falls in the window", () => {
    expect(ttmDpsFromRows([], TODAY, "PLN")).toEqual({ dps: null, reason: "no_ttm_dividends" })
    expect(ttmDpsFromRows([row({ status: "predicted" })], TODAY, "PLN")).toEqual({
      dps: null,
      reason: "no_ttm_dividends",
    })
  })

  it("rounds float dust away (the 0.57 + 2.84 + 3.20 case)", () => {
    const rows = GPW_ROWS.map((r) => row({ exDate: r.date, amount: r.amount, currency: r.currency }))
    const out = ttmDpsFromRows(rows, TODAY, "PLN")
    expect(out).toMatchObject({ dps: 6.61 })
    // exact to the store's 8 fraction digits, no 6.610000000000001
    expect((out as { dps: number }).dps.toFixed(8)).toBe("6.61000000")
  })
})

describe("latestStoredClose", () => {
  let db: DB
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]

  beforeEach(async () => {
    const t = await createTestDb()
    db = t.db
    client = t.client
    // PGlite cannot load postgres_fdw, so build the local stooq stand-in
    // tables + the price_bars_all view (prod uses foreign tables).
    for (const stmt of LOCAL_PRICE_BARS_SETUP_SQL) {
      await db.execute(sql.raw(stmt))
    }
  })

  afterEach(async () => {
    await client.close()
  })

  it("returns the newest close, highest-priority row per date", async () => {
    await db.insert(priceBars).values([
      { symbol: "ETFBDIVPL.WA", date: "2026-12-10", close: "280.10000000", source: "openst" },
      { symbol: "ETFBDIVPL.WA", date: "2026-12-15", close: "286.60000000", source: "openst" },
      { symbol: "ETFBDIVPL.WA", date: "2026-12-01", close: "275.00000000", source: "openst" },
    ])
    // A stooq/overflow pair on one date serves the stooq row (priority), the
    // same dedupe rule /price-bars applies.
    await db.execute(sql.raw(`
      INSERT INTO instruments.stooq_daily_pl (ticker, period, date, close)
      VALUES ('ETFBDIVPL.WA', 'd', '2026-12-15', 287.00000000);
    `))
    expect(await latestStoredClose(db, "ETFBDIVPL.WA")).toEqual({ date: "2026-12-15", close: 287 })
  })

  it("nulls a symbol without bars, and a non-positive close", async () => {
    expect(await latestStoredClose(db, "NOBARS.WA")).toBeNull()
    await db.insert(priceBars).values({ symbol: "ZERO.WA", date: "2026-12-15", close: "0", source: "openst" })
    expect(await latestStoredClose(db, "ZERO.WA")).toBeNull()
  })

  it("degrades to null when the price store cannot be read", async () => {
    // A database without the view (an environment missing the setup) must not
    // fail the request — the route answers its 404 instead.
    const bare = await createTestDb()
    try {
      expect(await latestStoredClose(bare.db, "ETFBDIVPL.WA")).toBeNull()
    } finally {
      await bare.client.close()
    }
  })
})

describe("deriveDividendMetrics", () => {
  let db: DB
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]

  beforeEach(async () => {
    mocked.fetchDividendHistory.mockReset()
    const t = await createTestDb()
    db = t.db
    client = t.client
    for (const stmt of LOCAL_PRICE_BARS_SETUP_SQL) {
      await db.execute(sql.raw(stmt))
    }
    // The venue facts that make ETFBDIVPL.WA resolve to PLN locally.
    await db.execute(sql.raw(`
      INSERT INTO instruments.exchange_reference (exchange_code, canonical_name, yahoo_suffix)
      VALUES ('WSE', 'Warsaw Stock Exchange', 'WA')
    `))
    await db.execute(sql.raw(`
      INSERT INTO instruments.ticker_reference (listing_key, ticker, exchange, name, asset_type, country_code)
      VALUES ('WSE::ETFBDIVPL', 'ETFBDIVPL', 'WSE', 'Beta ETF Dywidenda Plus', 'ETF', 'PL')
    `))
    await db.insert(priceBars).values({
      symbol: "ETFBDIVPL.WA",
      date: "2026-12-15",
      close: "286.60000000",
      source: "openst",
    })
  })

  afterEach(async () => {
    await client.close()
  })

  /** Seed the store warm so a test exercises derivation, not the walk. */
  async function seedWarm(rows = GPW_ROWS, currency = "PLN") {
    await upsertDividends(
      db,
      "ETFBDIVPL.WA",
      "biznesradar",
      rows.map((r) => ({ ...r, currency })),
      TODAY,
    )
    await markFetch(db, "ETFBDIVPL.WA", "history", "ok", NOW)
  }

  it("derives DPS 6.61 and a 2.3-percent yield for the ETFBDIVPL.WA case", async () => {
    await seedWarm()
    const out = await deriveDividendMetrics(db, "ETFBDIVPL.WA", NOW)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.metrics.dividendPerShare).toBe(6.61)
    // 100 × 6.61 / 286.60 — percent points, the provider dividend_yield unit.
    expect(out.metrics.dividendYield).toBeCloseTo(2.30635, 4)
    expect(out.metrics.currency).toBe("PLN")
    expect(out.metrics.priceDate).toBe("2026-12-15")
    expect(out.metrics.rowCount).toBe(3)
  })

  it("walks the provider once on a cold store and not on a warm one", async () => {
    mocked.fetchDividendHistory.mockResolvedValue(GPW_ROWS)
    const cold = await deriveDividendMetrics(db, "ETFBDIVPL.WA", NOW)
    expect(cold.ok).toBe(true)
    expect(mocked.fetchDividendHistory).toHaveBeenCalledTimes(1)
    expect(mocked.fetchDividendHistory).toHaveBeenCalledWith("ETFBDIVPL.WA")

    const warm = await deriveDividendMetrics(db, "ETFBDIVPL.WA", NOW)
    expect(warm.ok).toBe(true)
    expect(mocked.fetchDividendHistory).toHaveBeenCalledTimes(1)
  })

  it("refuses a symbol with no dividend history", async () => {
    mocked.fetchDividendHistory.mockResolvedValue([])
    expect(await deriveDividendMetrics(db, "ETFBDIVPL.WA", NOW)).toEqual({
      ok: false,
      reason: "no_dividend_history",
    })
  })

  it("refuses when the price store holds no bar for the symbol", async () => {
    await seedWarm()
    await db.delete(priceBars)
    expect(await deriveDividendMetrics(db, "ETFBDIVPL.WA", NOW)).toEqual({
      ok: false,
      reason: "missing_price",
    })
  })

  it("refuses when the instrument currency cannot be resolved locally", async () => {
    await seedWarm()
    await db.execute(sql.raw(`DELETE FROM instruments.ticker_reference`))
    await db.execute(sql.raw(`DELETE FROM instruments.exchange_reference`))
    expect(await deriveDividendMetrics(db, "ETFBDIVPL.WA", NOW)).toEqual({
      ok: false,
      reason: "unknown_price_currency",
    })
  })

  it("refuses when every paid row falls outside the TTM window", async () => {
    await seedWarm([
      { date: "2025-05-06", amount: "0.5700", currency: "PLN" },
      { date: "2025-08-03", amount: "2.8400", currency: "PLN" },
    ])
    expect(await deriveDividendMetrics(db, "ETFBDIVPL.WA", NOW)).toEqual({
      ok: false,
      reason: "no_ttm_dividends",
    })
  })

  it("refuses a dividend currency that is not the price currency", async () => {
    await seedWarm(GPW_ROWS, "USD")
    expect(await deriveDividendMetrics(db, "ETFBDIVPL.WA", NOW)).toEqual({
      ok: false,
      reason: "currency_mismatch",
    })
  })

  it("counts only the rows inside the window of a longer history", async () => {
    await seedWarm([
      { date: "2024-06-01", amount: "9.99", currency: "PLN" }, // outside the window
      ...GPW_ROWS,
    ])
    const out = await deriveDividendMetrics(db, "ETFBDIVPL.WA", NOW)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.metrics.dividendPerShare).toBe(6.61)
    expect(out.metrics.rowCount).toBe(3)
  })
})
