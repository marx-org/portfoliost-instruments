import { readFileSync } from "node:fs"
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest"
import { createTestDb } from "../db/test-db.js"
import type { StoredRow } from "./fundamentals.js"
import { rowIdentity } from "./fundamentals.js"
import * as upstream from "../adapters/cachest.js"
import { buildDividendYearSeries, buildFinancialTrendDatasets, buildHistoricalYieldSeries, dividendObservation, loadResearchDatasetInputs, selectCoveredYears, type CoverageWindow, type DividendObservation, type PriceObservation } from "./dividend-research-series.js"

const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/dividend-research/dataset-inputs.json", import.meta.url), "utf8"))
const now = new Date(fixture.now), asOf = "2026-11-29"
vi.mock("../adapters/cachest.js", async (original) => {
  const actual = await original<typeof upstream>()
  return { ...actual, fetchFundamentals: vi.fn(), fetchDividendHistory: vi.fn() }
})
function statements() {
  const result: { income: StoredRow[]; balance: StoredRow[]; cash: StoredRow[] } = { income: [], balance: [], cash: [] }
  for (const kind of ["income", "balance", "cash"] as const) {
    result[kind] = structuredClone(fixture.statements[kind].rows).map((payload: Record<string, unknown>) => ({ ...rowIdentity(payload)!, provider: fixture.statements[kind].provider, payload, fetchedAt: now }))
  }
  return result
}
function financialValue(input: ReturnType<typeof statements>, id: string, key: string) {
  return buildFinancialTrendDatasets(input, { asOf, range: "all" }).find((d) => d.id === id)!.series.find((s) => s.key === key)!.points.at(-1)!
}
function dividend(overrides: Partial<DividendObservation> = {}): DividendObservation {
  return { exDate: "2025-02-20", paymentDate: "2025-03-01", declarationDate: "2025-02-01", amount: 2, currency: "USD", type: "regular", status: "paid",
    knownAt: "2025-03-01T00:00:00Z", adjustment: "raw", adjustmentAsOf: null, provider: "original-test", fetchedAt: now.toISOString(), ...overrides }
}
const coverage: CoverageWindow[] = [{ start: "2025-01-01", end: "2026-12-31", currency: "USD", paidComplete: true, typeComplete: true, source: "Original complete coverage fixture" }]
const price: PriceObservation = { date: "2026-02-28", close: 20, currency: "USD", knownAt: "2026-02-28T21:00:00Z", adjustment: "raw", adjustmentAsOf: null }
const yields = (rows: DividendObservation[], prices: PriceObservation[] = [price], opts = {}) => buildHistoricalYieldSeries(rows, prices, ["2026-02-28"], { asOf, coverage, splits: [], splitsComplete: true, ...opts })[0]

describe("financial research datasets (#64)", () => {
  it("reconciles six charts with exact fiscal ends, signed outflows and distinct shares/debt", () => {
    const input = statements(), all = buildFinancialTrendDatasets(input, { asOf, range: "all" })
    expect(all.map((d) => d.id)).toEqual(["revenue", "fcf-payout", "eps-fcf", "cash-allocation", "shares", "balance-sheet"])
    expect(financialValue(input, "revenue", "revenue")).toMatchObject({ value: 120, fiscalYear: 2025, periodEnd: "2025-06-30", currency: "USD" })
    expect(financialValue(input, "fcf-payout", "fcfPayout").value).toBe(30)
    expect(financialValue(input, "eps-fcf", "eps").value).toBe(4)
    expect(financialValue(input, "eps-fcf", "fcfPerShare").value).toBe(4)
    expect(financialValue(input, "cash-allocation", "dividendsPaid").value).toBe(12)
    expect(financialValue(input, "cash-allocation", "buybacks").value).toBe(8)
    expect(financialValue(input, "shares", "sharesOutstanding").value).toBe(8) // not weighted-average 10
    expect(financialValue(input, "balance-sheet", "longTermDebt").value).toBe(20) // not total debt 99
  })

  it("range slots expose missing years, not fabricated observations or zero", () => {
    expect(selectCoveredYears([2020, 2021, 2023, 2026], 5)).toEqual({ years: [2022, 2023, 2024, 2025, 2026], coveredYears: [2023, 2026], missingYears: [2022, 2024, 2025] })
    for (const range of [5, 10, 15, 20, "all"] as const) {
      const data = buildFinancialTrendDatasets(statements(), { asOf, range })[0]
      expect(data.coveredYears).toEqual([2024, 2025])
      for (const year of data.missingYears) expect(data.series[0].points[data.years.indexOf(year)].value).toBeNull()
    }
  })

  it("joins FCF/share by exact compatible period, not position or calendar quarter", () => {
    const input = statements(); input.income.reverse()
    expect(financialValue(input, "eps-fcf", "fcfPerShare").value).toBe(4)
    input.income.find((r) => r.fiscalYear === 2025)!.periodEnd = "2025-06-27"
    expect(financialValue(input, "eps-fcf", "fcfPerShare")).toMatchObject({ value: null, reason: "incompatible_period" })
  })

  it("normalizes monetary/share scales once without multiplying EPS or ratios", () => {
    const unit = { currency: "USD", moneyScale: 1e6, perShareScale: 1, shareScale: 1e6, source: "Original units fixture" }
    const all = buildFinancialTrendDatasets(statements(), { asOf, range: "all", units: { income: unit, cash: unit, balance: unit } })
    expect(all[0].series[0].points.at(-1)!.value).toBe(120e6)
    expect(all[1].series[0].points.at(-1)!.value).toBe(30)
    expect(all[2].series.map((s) => s.points.at(-1)!.value)).toEqual([4, 4])
    expect(all[4].series[0].points.at(-1)!.value).toBe(8e6)
  })

  it("does not substitute net issuance, total debt or weighted-average shares for missing fields", () => {
    const input = statements()
    delete input.cash[0].payload.repurchase_of_common_equity
    delete input.balance[0].payload.long_term_debt
    delete input.balance[0].payload.ordinary_shares_number
    for (const [id, key] of [["cash-allocation", "buybacks"], ["balance-sheet", "longTermDebt"], ["shares", "sharesOutstanding"]]) {
      expect(financialValue(input, id, key).value).toBeNull()
    }
  })

  it("rejects positive repurchase outflow signs, preserves losses and guards denominators", () => {
    const input = statements(); input.cash[0].payload.repurchase_of_common_equity = 8
    expect(financialValue(input, "cash-allocation", "buybacks").reason).toBe("invalid_outflow_sign")
    input.cash[0].payload.free_cash_flow = -10
    expect(financialValue(input, "cash-allocation", "freeCashFlow").value).toBe(-10)
    expect(financialValue(input, "fcf-payout", "fcfPayout").value).toBeNull()
    input.income[0].payload.weighted_average_diluted_shares_outstanding = 0
    expect(financialValue(input, "eps-fcf", "fcfPerShare").reason).toBe("nonpositive_denominator")
  })

  it("CFO plus negative capex reproduces FCF without double sign reversal", () => {
    const input = statements(); delete input.cash[0].payload.free_cash_flow
    expect(financialValue(input, "cash-allocation", "freeCashFlow").value).toBe(40)
  })

  it("missing statement currency stays unknown; year-ended data is not relabelled FY", () => {
    const input = statements(); input.income[0].fiscalYear = null; delete input.income[0].payload.reported_currency
    expect(financialValue(input, "revenue", "revenue")).toMatchObject({ value: 120, currency: null, status: "partial", reason: "unknown_currency", periodLabel: "year_ended" })
  })

  it("does not show future filings or non-finite normalized outputs as known values", () => {
    const data = buildFinancialTrendDatasets(statements(), { asOf: "2025-07-01", range: "all" })
    expect(data[0].coveredYears).toEqual([2024])
    const huge = { currency: "USD", moneyScale: 1e308, perShareScale: 1, shareScale: 1, source: "Overflow fixture" }
    expect(buildFinancialTrendDatasets(statements(), { asOf, units: { income: huge } })[0].series[0].points.at(-1)!.value).toBeNull()
  })
})

describe("dividend payment series (#64)", () => {
  it("keeps 1+2 regular and 5 special separate, with explicit complete coverage", () => {
    const periods = [{ key: "2025", start: "2025-01-01", end: "2025-12-31", currency: "USD", basis: "calendar_payment" as const }]
    const rows = [dividend({ amount: 1 }), dividend({ amount: 2, paymentDate: "2025-09-01" }), dividend({ amount: 5, type: "special", paymentDate: "2025-10-01" })]
    expect(buildDividendYearSeries(rows, { asOf, periods, coverage, splitsComplete: true })[0]).toMatchObject({ paid: { regular: 3, special: 5 }, complete: true, ytd: false })
  })

  it("does not turn predicted-null or declared amounts into paid DPS", () => {
    const rows = [dividend({ amount: 1 }), dividend({ status: "predicted", amount: null }), dividend({ status: "declared", amount: 100 })]
    const result = buildDividendYearSeries(rows, { asOf, coverage, splitsComplete: true })[0]
    expect(result.paid.regular).toBe(1)
    expect(result.predicted.regular).toBeNull()
    expect(result.declared.regular).toBe(100)
  })

  it("assigns known payment dates to off-calendar fiscal periods and marks current YTD", () => {
    const periods = [{ key: "FY2026", start: "2025-07-01", end: "2026-06-30", currency: "USD", basis: "fiscal_payment" as const }]
    const rows = [dividend({ amount: 2, paymentDate: "2025-09-01" })]
    expect(buildDividendYearSeries(rows, { asOf: "2026-01-01", periods, coverage, splitsComplete: true })[0]).toMatchObject({ period: { key: "FY2026", basis: "fiscal_payment" }, paid: { regular: 2 }, ytd: true, complete: false })
    expect(buildDividendYearSeries([dividend({ paymentDate: "2027-01-01", status: "predicted", amount: null })], { asOf, splitsComplete: true })[0]).toMatchObject({ future: true, ytd: false, shareComparable: false, shareAsOf: null })
  })

  it("distinguishes evidenced zero from unknown/gapped history", () => {
    const periods = [{ key: "2025", start: "2025-01-01", end: "2025-12-31", currency: "USD", basis: "calendar_payment" as const }]
    expect(buildDividendYearSeries([], { asOf, periods, coverage, splitsComplete: true })[0].paid.regular).toBe(0)
    expect(buildDividendYearSeries([], { asOf, periods })[0].paid.regular).toBeNull()
    expect(buildDividendYearSeries([dividend({ type: "unknown" })], { asOf, periods, coverage })[0].complete).toBe(false)
    expect(buildDividendYearSeries([dividend({ status: "unknown" })], { asOf, periods, coverage })[0].complete).toBe(false)
  })

  it("missing pay date stays unassigned; raw status/type absence cannot inherit legacy paid/regular", () => {
    const raw = dividendObservation({ symbol: "TEST", exDate: "2025-01-01", paymentDate: null, declarationDate: null, amount: "1", currency: "USD", status: "paid", provider: null, payload: { date: "2025-01-01", amount: "1" }, fetchedAt: now })
    expect(raw).toMatchObject({ paymentDate: null, type: "unknown", status: "unknown", adjustment: "unknown" })
    expect(buildDividendYearSeries([dividend({ paymentDate: null })], { asOf })).toHaveLength(0)
  })

  it("normalizes annual paid DPS to period-end shares and never treats a split as a cut", () => {
    const rows = [dividend({ amount: 1 }), dividend({ amount: 2, paymentDate: "2025-09-01" })]
    const adjusted = buildDividendYearSeries(rows, { asOf, coverage, splitsComplete: true, splits: [{ date: "2025-09-01", newSharesPerOldShare: 2 }] })[0]
    expect(adjusted.paid.regular).toBe(2.5) // 1/2 pre-split + 2 post-split
    expect(adjusted.shareComparable).toBe(true)
  })

  it("unknown annual share adjustment cannot become a complete DPS total", () => {
    const result = buildDividendYearSeries([dividend({ adjustment: "unknown" })], { asOf, coverage, splitsComplete: true })[0]
    expect(result.paid.regular).toBeNull()
    expect(result.complete).toBe(false)
  })
})

describe("point-in-time regular paid yields (#64)", () => {
  it("uses paid regular DPS, contemporaneous price, and excludes special/declared/future payments", () => {
    const rows = [dividend(), dividend({ type: "special", amount: 5 }), dividend({ status: "declared", amount: 50 }), dividend({ paymentDate: "2026-03-01", amount: 100 })]
    expect(yields(rows)).toMatchObject({ dps: 2, price: 20, yieldPercent: 10, status: "available" })
  })

  it("adjusts old dividends only for splits effective by the comparison date", () => {
    const splits = [{ date: "2025-09-01", newSharesPerOldShare: 2 }, { date: "2026-03-01", newSharesPerOldShare: 10 }]
    expect(yields([dividend()], [price], { splits })).toMatchObject({ dps: 1, yieldPercent: 5 })
    expect(yields([dividend()], [{ ...price, adjustment: "split_adjusted", adjustmentAsOf: "2026-03-01" }])).toMatchObject({ yieldPercent: null, reason: "unknown_adjustment" })
  })

  it("normalizes a carried-forward raw price when a split occurred after its close", () => {
    const carried = { ...price, date: "2026-02-27", knownAt: "2026-02-27T21:00:00Z" }
    expect(yields([dividend()], [carried], { splits: [{ date: "2026-02-28", newSharesPerOldShare: 2 }] })).toMatchObject({ dps: 1, price: 10, yieldPercent: 10 })
  })

  it("does not use later announcements, next-day prices or unknown adjustments", () => {
    expect(yields([dividend({ knownAt: "2026-03-01T00:00:00Z" })]).reason).toBe("missing_publication_time")
    expect(yields([dividend()], [{ ...price, date: "2026-03-01" }]).reason).toBe("missing_price")
    expect(yields([dividend({ adjustment: "unknown" })]).reason).toBe("unknown_adjustment")
    expect(yields([dividend()], [{ ...price, adjustment: "total_return" }]).reason).toBe("unknown_adjustment")
    expect(yields([dividend({ type: "special", knownAt: "2026-03-01T00:00:00Z" })]).reason).toBe("missing_publication_time")
  })

  it("unknown type/status/payment/currency/coverage is unavailable, not zero", () => {
    expect(yields([dividend({ type: "unknown" })]).reason).toBe("unknown_type")
    expect(yields([dividend({ status: "unknown" })]).reason).toBe("unknown_status")
    expect(yields([dividend({ paymentDate: null })]).reason).toBe("unknown_payment_date")
    expect(yields([dividend({ status: "unknown", paymentDate: null })]).yieldPercent).toBeNull()
    expect(yields([dividend({ currency: "EUR" })]).reason).toBe("missing_currency_or_amount")
    expect(yields([dividend()], [price], { coverage: [] }).reason).toBe("incomplete_coverage")
    expect(yields([], [price], { coverage: [] }).yieldPercent).toBeNull()
    expect(yields([]).yieldPercent).toBe(0)
  })

  it("uses a calendar anniversary across leap day, not a fixed 365-day window", () => {
    const dated = (paymentDate: string, amount: number) => dividend({ exDate: paymentDate, declarationDate: null, paymentDate, amount, knownAt: `${paymentDate}T00:00:00Z` })
    const result = buildHistoricalYieldSeries([dated("2023-02-28", 100), dated("2023-03-01", 2), dated("2024-03-01", 100)],
      [{ ...price, date: "2024-02-29", knownAt: "2024-02-29T21:00:00Z" }], ["2024-02-29"],
      { asOf: "2024-02-29", coverage: [{ ...coverage[0], start: "2023-02-28", end: "2024-02-29" }], splits: [], splitsComplete: true })
    expect(result[0]).toMatchObject({ dps: 2, yieldPercent: 10 })
  })
})

describe("existing persisted dataset read-through (#64)", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>["db"], client: Awaited<ReturnType<typeof createTestDb>>["client"]
  beforeAll(async () => { const t = await createTestDb(); db = t.db; client = t.client })
  afterAll(async () => { await client.close() })
  it("warm read makes zero repeated statement/dividend upstream calls and preserves raw lineage", async () => {
    vi.mocked(upstream.fetchFundamentals).mockImplementation(async (_symbol, kind) => structuredClone(fixture.statements[kind]))
    vi.mocked(upstream.fetchDividendHistory).mockResolvedValue(structuredClone(fixture.dividends))
    const first = await loadResearchDatasetInputs(db, fixture.symbol, { now })
    expect(upstream.fetchFundamentals).toHaveBeenCalledTimes(3)
    expect(upstream.fetchDividendHistory).toHaveBeenCalledTimes(1)
    vi.mocked(upstream.fetchFundamentals).mockRejectedValue(new Error("Cache/provider unavailable"))
    vi.mocked(upstream.fetchDividendHistory).mockRejectedValue(new Error("Cache/provider unavailable"))
    const warm = await loadResearchDatasetInputs(db, fixture.symbol, { now })
    expect(upstream.fetchFundamentals).toHaveBeenCalledTimes(3)
    expect(upstream.fetchDividendHistory).toHaveBeenCalledTimes(1)
    expect(warm.dividends.map((r) => ({ amount: r.amount, type: r.type, status: r.status, paymentDate: r.paymentDate }))).toEqual(first.dividends.map((r) => ({ amount: r.amount, type: r.type, status: r.status, paymentDate: r.paymentDate })))
    expect(warm.dividends.find((r) => r.status === "predicted")?.amount).toBeNull()
    expect(financialValue(warm.statements, "fcf-payout", "fcfPayout").value).toBe(30)
  })
})
