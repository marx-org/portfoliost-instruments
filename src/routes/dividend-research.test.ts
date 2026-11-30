import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Hono } from "hono"
import { registerDividendResearchRoutes } from "./dividend-research.js"
import { serviceOrUserMiddleware } from "../auth.js"
import * as cachest from "../adapters/cachest.js"
import type { DB } from "../db/index.js"
import { DIVIDEND_METHODOLOGY } from "../services/dividend-research-methodology.js"
import { markFetch as markFundamentalsFetch, upsertMetrics, upsertStatements } from "../services/fundamentals.js"
import { markFetch as markDividendFetch, upsertDividends } from "../services/dividends-store.js"
import { dividendResearchAnalysisEntries as analysisEntries, dividendResearchReviews as reviews, priceBars, tickerReference } from "../db/schema.js"

const dbState = vi.hoisted(() => ({ db: null as unknown }))
vi.mock("../db/index.js", () => ({ getDb: () => dbState.db, closeDb: async () => {} }))
vi.mock("../adapters/cachest.js", () => ({
  UpstreamError: class UpstreamError extends Error { constructor(public url: string, public status: number) { super(`upstream ${status}`) } },
  fetchFundamentals: vi.fn(), fetchDividendHistory: vi.fn(), fetchMetrics: vi.fn(),
}))
const mocked = vi.mocked(cachest, true)
const USER = { "X-User-Id": "user-1", "X-User-Email": "t@example.com" }
const asOf = new Date("2026-11-30T00:00:00Z")
const listingKey = "NYSE::TEST"
const hash = "a".repeat(64)

function app() {
  const h = new Hono()
  h.use("*", serviceOrUserMiddleware)
  registerDividendResearchRoutes(h)
  return h
}
function req(path: string, init?: RequestInit) { return app().request(path, { headers: USER, ...init }) }
async function seed(t: { db: DB; client: { close: () => Promise<void> } }) {
  const db = t.db
  await db.insert(tickerReference).values({ listingKey, ticker: "TEST", exchange: "NYSE", name: "Test Corp", assetType: "Stock", countryCode: "US" })
  await db.insert(tickerReference).values({ listingKey: "NYSE::NOPAY", ticker: "NOPAY", exchange: "NYSE", name: "No Pay Corp", assetType: "Stock", countryCode: "US" })
  await db.insert(tickerReference).values({ listingKey: "BOND::B1", ticker: "B1", exchange: "BOND", name: "Bond One", assetType: "Bond", countryCode: "PL" })
  await upsertStatements(db, "TEST", { statement: "income", period: "annual" }, "fmp", [
    { period_ending: "2025-12-31", fiscal_year: 2025, fiscal_period: "FY", total_revenue: 100, diluted_earnings_per_share: 2, reported_currency: "USD", accepted_date: "2026-01-01" },
  ])
  await upsertStatements(db, "TEST", { statement: "balance", period: "annual" }, "fmp", [
    { period_ending: "2025-12-31", fiscal_year: 2025, fiscal_period: "FY", total_common_equity: 50, reported_currency: "USD", accepted_date: "2026-01-01" },
  ])
  await upsertStatements(db, "TEST", { statement: "cash", period: "annual" }, "fmp", [
    { period_ending: "2025-12-31", fiscal_year: 2025, fiscal_period: "FY", free_cash_flow: 10, reported_currency: "USD", accepted_date: "2026-01-01" },
  ])
  await upsertStatements(db, "TEST", { statement: "income", period: "quarter" }, "fmp", [
    { period_ending: "2026-09-30", fiscal_year: 2026, fiscal_period: "Q3", total_revenue: 30, diluted_earnings_per_share: 0.5, reported_currency: "USD", accepted_date: "2026-10-15" },
  ])
  for (const scope of ["income:annual", "balance:annual", "cash:annual", "income:quarter"]) await markFundamentalsFetch(db, "TEST", scope, "ok", asOf)
  await upsertDividends(db, "TEST", "openst", [{ ex_dividend_date: "2026-01-01", payment_date: "2026-02-01", amount: 1, currency: "USD", status: "paid" }], "2026-11-30")
  await markDividendFetch(db, "TEST", "history", "ok", asOf)
  await upsertMetrics(db, "TEST", { currency: "USD", pe: 18, forwardPe: 16, priceFcf: 12, chowder: 30, fcfPayout: 50, roce: 15, leverage: 1.5, noCutYears: 7 })
  await markFundamentalsFetch(db, "TEST", "metrics", "ok", asOf)
  const today = asOf.toISOString().slice(0, 10)
  await db.insert(priceBars).values({ symbol: "TEST", date: today, close: "120", source: "openst" })
  await db.insert(reviews).values({
    listingKey, reviewId: "test-2026-11", version: 1, schemaVersion: 1, methodologyVersion: DIVIDEND_METHODOLOGY,
    reviewedAt: new Date("2026-11-01T00:00:00Z"), author: "Test Author",
    sources: [{ url: "https://example.com/test", label: "Original test source", publishedAt: "2026-10-01T00:00:00Z", permission: "test" }],
    sections: { thesis: { en: "Stable compounder", pl: "Stabilny compounder", sourceUrl: "https://example.com/test" },
      risks: { en: "Valuation risk", pl: "Ryzyko wyceny", sourceUrl: null },
      valuation: { en: "Fair value 100", pl: "Wartosc 100", sourceUrl: null },
      conclusion: { en: "Fairly valued", pl: "Ugruntowana wycena", sourceUrl: null } },
    frozenInputs: { asOf: "2026-11-01T00:00:00Z", currency: "USD", period: null, shareBasis: "ordinary_common_share", coverage: "available", values: { conclusion: "Fairly valued", safetyExplanation: "Long record" }, scoreComponents: [] },
    safetyScore: "80", safetyRating: "Safe", fairValue: "100", currency: "USD", basis: "TTM", contentHash: hash,
  })
  for (const [i, kind] of (["update", "deep-dive", "note"] as const).entries()) {
    await db.insert(analysisEntries).values({ listingKey, entryId: `entry-${i}`, kind, publishedAt: new Date(`2026-11-0${i + 1}T00:00:00Z`),
      reviewId: i < 2 ? "test-2026-11" : null, previousReviewId: null, titleEn: `Title ${i}`, titlePl: `Tytul ${i}`,
      summaryEn: `Summary ${i}`, summaryPl: `Streszczenie ${i}`, sourceUrl: null,
      provenance: { author: "Test Author", permission: "test", sources: [] }, contentHash: hash })
  }
}
function useStore() {
  let store: { db: DB; client: { close: () => Promise<void> } } | null = null
  beforeEach(async () => {
    const { createTestDb } = await import("../db/test-db.js")
    store = await createTestDb() as any
    dbState.db = store!.db
    mocked.fetchFundamentals.mockReset().mockResolvedValue({ provider: null, rows: [] })
    mocked.fetchDividendHistory.mockReset().mockResolvedValue([])
    mocked.fetchMetrics.mockReset().mockResolvedValue({})
  })
  afterEach(async () => { await store!.client.close(); dbState.db = null })
  return () => store!
}
const useDb = useStore()

describe("dividend-research endpoints (#68)", () => {
  it("requires auth and validates listing/range/review", async () => {
    useDb()
    expect((await app().request("/TEST/dividend-research")).status).toBe(401)
    expect((await req("/ZZZ/dividend-research")).status).toBe(404)
    await seed(useDb())
    expect((await req("/TEST/dividend-research?years=7")).status).toBe(400)
    expect((await req("/TEST/dividend-research?reviewId=nope")).status).toBe(404)
    expect((await req("/TEST/dividend-research?reviewId=test-2026-11")).status).toBe(200)
  })

  it("assembles a contract-shaped card with stable listing and separate review", async () => {
    const t = useDb(); await seed(t)
    const res = await req("/TEST/dividend-research?years=10")
    expect(res.status).toBe(200)
    const card = await res.json() as any
    expect(card.symbol).toBe("TEST")
    expect(card.listing).toBe(listingKey)
    expect(card.synthetic).toBe(false)
    expect(card.sections).toHaveLength(11)
    expect(card.review).toMatchObject({ id: "test-2026-11", author: "Test Author", methodologyVersion: DIVIDEND_METHODOLOGY })
    expect(card.coverage).toMatchObject({ currency: "USD", currencySource: "provider" })
    expect(card.valuation).toMatchObject({ price: 120, pe: 18, safetyRating: "Safe", analystFairValue: 100 })
    expect(card.valuation.conclusion).toBe("Fairly valued")
    expect(card.charts.length).toBeGreaterThan(0)
    expect(card.provenance.reviewedAt).toBe("2026-11-01T00:00:00.000Z")
    const calls = mocked.fetchFundamentals.mock.calls.length
    await req("/TEST/dividend-research?years=10")
    expect(mocked.fetchFundamentals.mock.calls.length).toBe(calls)
  })

  it("serves a known issuer without a review as a partial card and non-equity as not_applicable", async () => {
    const t = useDb(); await seed(t)
    const nopay = await (await req("/NOPAY/dividend-research")).json() as any
    expect(nopay.review ?? null).toBeNull()
    expect(nopay.sections.find((s: any) => s.key === "dividend-policy").status).toBe("not_applicable")
    expect(nopay.sections.some((s: any) => s.status === "partial" || s.status === "unavailable")).toBe(true)
    const bond = await (await req("/B1/dividend-research")).json() as any
    expect(bond.sections.every((s: any) => s.status === "not_applicable")).toBe(true)
  })

  it("paginates the archive deterministically and rejects bad filters", async () => {
    const t = useDb(); await seed(t)
    const p1 = await (await req("/TEST/dividend-research/analysis?limit=2")).json() as any
    expect(p1.items).toHaveLength(2)
    expect(p1.nextCursor).toBeTruthy()
    const p2 = await (await req(`/TEST/dividend-research/analysis?limit=2&cursor=${encodeURIComponent(p1.nextCursor)}`)).json() as any
    expect(p2.items).toHaveLength(1)
    expect(p2.nextCursor).toBeNull()
    const updates = await (await req("/TEST/dividend-research/analysis?kind=update")).json() as any
    expect(updates.items.every((i: any) => i.kind === "update")).toBe(true)
    expect((await req("/TEST/dividend-research/analysis?kind=bogus")).status).toBe(400)
    expect((await req("/TEST/dividend-research/analysis?cursor=bad")).status).toBe(400)
  })

  it("calculates all model families and rejects invalid scenarios without writes", async () => {
    const t = useDb(); await seed(t)
    const before = await t.db.select().from(reviews)
    const entriesBefore = await t.db.select().from(analysisEntries)
    const base = { model: "dcf", basis: "TTM", scenario: "base", perShareBaseline: 5, horizon: 10, stageGrowth: 3, discountRate: 8, terminalMode: "growth", terminalGrowth: 2 }
    const dcf = await req("/TEST/dividend-research/valuation", { method: "POST", body: JSON.stringify(base) })
    expect(dcf.status).toBe(200)
    expect((await dcf.json() as any).model).toBe("dcf")
    const ddm = await req("/TEST/dividend-research/valuation", { method: "POST", body: JSON.stringify({ ...base, model: "ddm" }) })
    expect(ddm.status).toBe(200)
    const pe = await req("/TEST/dividend-research/valuation", { method: "POST", body: JSON.stringify({ ...base, model: "pe", terminalMode: "multiple", terminalMultiple: 15, terminalGrowth: null }) })
    expect(pe.status).toBe(200)
    const ps = await req("/TEST/dividend-research/valuation", { method: "POST", body: JSON.stringify({ ...base, model: "ps", basis: "revenue", terminalMode: "multiple", terminalMultiple: 2, terminalGrowth: null }) })
    expect(ps.status).toBe(200)
    const earnings = await req("/TEST/dividend-research/valuation", { method: "POST", body: JSON.stringify({ ...base, model: "earnings", terminalMode: "multiple", terminalMultiple: 15, terminalGrowth: null }) })
    expect(earnings.status).toBe(200)
    expect((await req("/TEST/dividend-research/valuation", { method: "POST", body: JSON.stringify({ ...base, discountRate: 2 }) })).status).toBe(422)
    expect((await req("/TEST/dividend-research/valuation", { method: "POST", body: JSON.stringify({ ...base, perShareBaseline: -1 }) })).status).toBe(422)
    expect((await req("/TEST/dividend-research/valuation", { method: "POST", body: JSON.stringify({ ...base, terminalMode: "multiple", terminalGrowth: null, presets: [{ source: "custom", min: 20, max: 10 }] }) })).status).toBe(422)
    expect(await t.db.select().from(reviews)).toEqual(before)
    expect(await t.db.select().from(analysisEntries)).toEqual(entriesBefore)
  })

  it("degrades one failed source without a synthetic fallback and warms without duplicate fetches", async () => {
    const t = useDb(); await seed(t)
    mocked.fetchFundamentals.mockReset().mockImplementation(async (_symbol: string, statement: string) => {
      if (statement === "balance") throw new Error("source down")
      return { provider: null, rows: [] }
    })
    const partial = await req("/NOPAY/dividend-research")
    expect(partial.status).toBe(200)
    expect((await partial.json() as any).symbol).toBe("NOPAY")
    const calls = mocked.fetchFundamentals.mock.calls.length
    await req("/NOPAY/dividend-research")
    // Only the failed balance scope is retried; successful warm scopes are not.
    expect(mocked.fetchFundamentals.mock.calls.length).toBe(calls + 1)
  })
})