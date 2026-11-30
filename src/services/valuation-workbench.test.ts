import { describe, expect, it } from "vitest"
import {
  buildForecastScenarios,
  buildMultiplePresets,
  calculateDiscountedEarnings,
  calculateEarningsMultiple,
  calculatePriceReturn,
  calculateRevenueMultiple,
  calculateWorkbench,
  validateWorkbenchRequest,
  type ForecastYear,
} from "./valuation-workbench.js"
import { calculateDcf, calculateDdm } from "./dividend-valuation.js"

const asOf = "2026-11-30T00:00:00Z"
const basis = { listingKey: "NYSE::WORKBENCHTEST", currency: "USD", shareBasis: "ordinary_common_share", shareAsOf: "2026-11-30" }
const source = { kind: "user" as const, label: "Explicit original test assumptions", url: null, asOf, coverageComplete: false }
const base = {
  ...basis, source, scenario: "base" as const, basis: "TTM" as const, horizon: 5, stageGrowth: 0, discountRate: 10,
  terminalMode: "multiple" as const, terminalMultiple: 10, terminalGrowth: null, terminalDiscountRate: null,
  exitPe: null, exitPs: null, presets: [], forecast: [], baselineYear: 2025,
}
const context = { asOf, market: { ...basis, price: 10, asOf } }

describe("independent workbench goldens (#67)", () => {
  it("earnings P/E exit price discounts only the terminal price", () => {
    const result = calculateEarningsMultiple({ ...base, method: "pe", perShareBaseline: 2, exitPe: 10 }, context)
    expect(result.futurePrice).toBeCloseTo(20, 10)
    expect(result.presentValueTerminal).toBeCloseTo(12.4184264611831, 10)
    expect(result.presentValueFlows).toBe(0)
    expect(result.intrinsicValue).toBeCloseTo(12.4184264611831, 10)
    expect(result.priceReturn.appreciation).toBeCloseTo(100, 10)
    expect(result.priceReturn.cagr).toBeCloseTo(14.8698354997, 8)
    expect(result.limitations).toContain("exit_price_not_dcf")
  })

  it("revenue P/S works with positive sales and negative EPS", () => {
    const forecast: ForecastYear[] = [{ year: 2030, source: "analyst", revenue: null, netIncome: null, eps: -1, margin: null,
      salesPerShare: 5, dilutedShares: null, sourceLabel: "Analyst EPS loss", sourceUrl: null, asOf: null, periodEnd: null,
      currency: "USD", shareBasis: basis.shareBasis, shareAsOf: basis.shareAsOf }]
    const result = calculateRevenueMultiple({ ...base, method: "ps", perShareBaseline: 5, exitPs: 2, terminalMultiple: null, forecast }, context)
    expect(result.futurePrice).toBeCloseTo(10, 10)
    expect(result.presentValueTerminal).toBeCloseTo(6.20921323058155, 10)
    expect(result.intrinsicValue).toBeCloseTo(6.20921323058155, 10)
    expect(result.limitations).toContain("valid_with_negative_eps")
    expect(() => calculateEarningsMultiple({ ...base, method: "pe", perShareBaseline: 2, exitPe: 10, forecast }, context)).toThrow(/positive future EPS/)
  })

  it("discounted earnings discounts EPS flows plus an exit-P/E terminal proxy", () => {
    const result = calculateDiscountedEarnings({ ...base, method: "earnings", perShareBaseline: 2, exitPe: 10 }, context)
    expect(result.presentValueFlows).toBeCloseTo(7.5815735388169, 10)
    expect(result.presentValueTerminal).toBeCloseTo(12.4184264611831, 10)
    expect(result.intrinsicValue).toBeCloseTo(20, 10)
    expect(result.futurePrice).toBeCloseTo(20, 10)
    expect(result.limitations).toContain("discounted_earnings_proxy_not_cash_flow")
    expect(result).not.toHaveProperty("cashFlowBasis")
  })

  it("scenario names add no factor and price return never uses dividends", () => {
    const values = (["optimistic", "base", "pessimistic"] as const).map((scenario) =>
      calculateEarningsMultiple({ ...base, method: "pe", perShareBaseline: 2, exitPe: 10, scenario }, context).intrinsicValue)
    expect(values).toEqual([values[0], values[0], values[0]])
    const negative = calculatePriceReturn(80, 60, 5)
    expect(negative.appreciation).toBeCloseTo(-25, 10)
    expect(negative.cagr).toBeLessThan(0)
    expect(negative).not.toHaveProperty("dividends")
    expect(calculatePriceReturn(0, 60, 5).cagr).toBeNull()
    expect(calculatePriceReturn(80, -1, 5).cagr).toBeNull()
  })

  it("preset bounds use the same exit multiple and discount factor", () => {
    const result = calculateEarningsMultiple({ ...base, method: "pe", perShareBaseline: 2, exitPe: 10,
      presets: [{ source: "historical", label: "5y", min: 8, max: 12, asOf }] }, context)
    expect(result.bounds).toHaveLength(1)
    expect(result.bounds[0].futurePriceMin).toBeCloseTo(16, 10)
    expect(result.bounds[0].futurePriceMax).toBeCloseTo(24, 10)
    expect(result.bounds[0].presentValueMin).toBeCloseTo(16 / 1.1 ** 5, 10)
    expect(result.bounds[0].presentValueMax).toBeCloseTo(24 / 1.1 ** 5, 10)
  })
})

describe("forecast grids and provenance (#67)", () => {
  const baseline = { year: 2025, revenue: 100, netIncome: 10, eps: 1, salesPerShare: 10, dilutedShares: 10 }
  const path = { mode: "revenue" as const, revenueGrowth: 10, margin: 10, dilutedShares: [10, 20] }
  const paths = { optimistic: path, base: path, pessimistic: path }

  it("models revenue/net income/EPS/sales per share with explicit share changes", () => {
    const grid = buildForecastScenarios({ ...basis, asOf, baseline, horizon: 2, paths })
    expect(grid.scenarios.base).toHaveLength(2)
    expect(grid.scenarios.base[0]).toMatchObject({ year: 2026, eps: 1.1, source: "model" })
    expect(grid.scenarios.base[0].revenue).toBeCloseTo(110, 10)
    expect(grid.scenarios.base[0].netIncome).toBeCloseTo(11, 10)
    expect(grid.scenarios.base[0].salesPerShare).toBeCloseTo(11, 10)
    expect(grid.scenarios.base[0].dilutedShares).toBe(10)
    expect(grid.scenarios.base[1]).toMatchObject({ year: 2027, source: "model", dilutedShares: 20 })
    expect(grid.scenarios.base[1].eps).toBeCloseTo(0.605, 10)
    expect(grid.scenarios.base[1].revenue).toBeCloseTo(121, 10)
    expect(grid.scenarios.base[1].netIncome).toBeCloseTo(12.1, 10)
    expect(grid.scenarios.base[1].salesPerShare).toBeCloseTo(6.05, 10)
    expect(grid.scenarios.optimistic).toEqual(grid.scenarios.base)
    expect(grid.scenarios.pessimistic).toEqual(grid.scenarios.base)
    expect(grid.actual).toEqual([])
  })

  it("uses explicit per-scenario assumptions and per-year growth vectors", () => {
    const varied = { optimistic: { ...path, revenueGrowth: 20 }, base: path, pessimistic: { ...path, revenueGrowth: 0 } }
    const grid = buildForecastScenarios({ ...basis, asOf, baseline, horizon: 2, paths: varied })
    expect(grid.scenarios.base[1].revenue).toBeCloseTo(121, 10)
    expect(grid.scenarios.optimistic[1].revenue).toBeCloseTo(144, 10)
    expect(grid.scenarios.pessimistic[1].revenue).toBeCloseTo(100, 10)
    const vector = buildForecastScenarios({ ...basis, asOf, baseline, horizon: 2,
      paths: { optimistic: { ...path, revenueGrowth: [10, 20] }, base: { ...path, revenueGrowth: [10, 20] }, pessimistic: { ...path, revenueGrowth: [10, 20] } } })
    expect(vector.scenarios.base[0].revenue).toBeCloseTo(110, 10)
    expect(vector.scenarios.base[1].revenue).toBeCloseTo(132, 10)
    expect(vector.scenarios.base[1].eps).toBeCloseTo(0.66, 10)
  })

  it("keeps actual history read-only and applies override → analyst → model", () => {
    const actual: ForecastYear = { year: 2025, source: "actual", revenue: 100, netIncome: 10, eps: 1, margin: 10,
      salesPerShare: 10, dilutedShares: 10, sourceLabel: "Reported", sourceUrl: null, asOf, periodEnd: "2025-12-31", currency: "USD", shareBasis: basis.shareBasis, shareAsOf: basis.shareAsOf }
    const analyst: ForecastYear = { year: 2026, source: "analyst", revenue: null, netIncome: null, eps: 2, margin: null,
      salesPerShare: null, dilutedShares: null, sourceLabel: "Consensus", sourceUrl: null, asOf, periodEnd: null, currency: "USD", shareBasis: basis.shareBasis, shareAsOf: basis.shareAsOf }
    const override: ForecastYear = { ...analyst, year: 2027, source: "user-override", sourceLabel: "Owner", eps: 0.5 }
    const grid = buildForecastScenarios({ ...basis, asOf, baseline, horizon: 2, paths, actualYears: [actual], analystYears: [analyst], overrides: [override] })
    expect(grid.actual).toEqual([actual])
    expect(grid.scenarios.base[0].source).toBe("analyst")
    expect(grid.scenarios.base[0].eps).toBe(2)
    expect(grid.scenarios.base[1].source).toBe("user-override")
    expect(grid.scenarios.base[1].eps).toBe(0.5)
    expect(grid.scenarios.base[1].revenue).toBeCloseTo(121, 10)
    expect(() => buildForecastScenarios({ ...basis, asOf, baseline, horizon: 2, paths,
      overrides: [{ ...override, year: 2025 }] })).toThrow(/read-only/)
  })

  it("supports direct EPS growth without inventing revenue or net income", () => {
    const grid = buildForecastScenarios({ ...basis, asOf, baseline, horizon: 2,
      paths: { optimistic: { mode: "eps", epsGrowth: 0, dilutedShares: [10, 20] }, base: { mode: "eps", epsGrowth: 0, dilutedShares: [10, 20] }, pessimistic: { mode: "eps", epsGrowth: 0, dilutedShares: [10, 20] } } })
    expect(grid.scenarios.base[0]).toMatchObject({ eps: 1, revenue: null, netIncome: null, salesPerShare: null, dilutedShares: 10 })
    expect(grid.scenarios.base[1]).toMatchObject({ eps: 1, revenue: null, netIncome: null, dilutedShares: 20 })
  })

  it("does not invent analyst years or preset data", () => {
    const grid = buildForecastScenarios({ ...basis, asOf, baseline, horizon: 2, paths })
    expect(grid.scenarios.base.every((r) => r.source === "model")).toBe(true)
    const presets = buildMultiplePresets({ metric: "pe", asOf, currency: "USD", shareBasis: basis.shareBasis, shareAsOf: basis.shareAsOf })
    expect(presets.presets).toEqual([])
    expect(presets.historical.reason).toBe("missing_history")
    expect(presets.consensus.reason).toBe("missing_consensus")
  })

  it("rejects conflicting override accounting and missing explicit assumptions", () => {
    const bad = { ...base, method: "pe" as const, perShareBaseline: 2, exitPe: 10,
      forecast: [{ year: 2030, source: "user-override", revenue: 100, netIncome: 11, margin: 10, eps: 1, salesPerShare: 10, dilutedShares: 10 }] }
    expect(() => validateWorkbenchRequest(bad, asOf)).toThrow(/disagree/)
    expect(() => buildForecastScenarios({ ...basis, asOf, baseline, horizon: 2,
      paths: { optimistic: { mode: "revenue", margin: 10 }, base: path, pessimistic: path } })).toThrow(/revenueGrowth/)
  })
})

describe("source-labelled presets (#67)", () => {
  const dates = ["2021-12-31", "2022-03-31", "2022-06-30", "2022-09-30", "2022-12-31",
    "2023-03-31", "2023-06-30", "2023-09-30", "2023-12-31", "2024-03-31", "2024-06-30", "2024-09-30",
    "2024-12-31", "2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31", "2026-03-31", "2026-06-30", "2026-09-30"]

  it("requires 20 consecutive valid quarter-end samples and uses then-known denominators", () => {
    const historical = dates.map((date) => ({ date, price: 10, earningsPerShare: 1, denominatorKnownAt: date }))
    const result = buildMultiplePresets({ metric: "pe", asOf, currency: "USD", shareBasis: basis.shareBasis, shareAsOf: basis.shareAsOf, historical })
    expect(result.historical.preset).toMatchObject({ source: "historical", min: 10, max: 10, asOf: "2026-09-30T00:00:00Z" })
    expect(result.historical.observations).toBe(20)
    const short = buildMultiplePresets({ metric: "pe", asOf, currency: "USD", shareBasis: basis.shareBasis, shareAsOf: basis.shareAsOf, historical: historical.slice(1) })
    expect(short.historical.preset).toBeNull()
    expect(short.historical.reason).toBe("incomplete_coverage")
    const stale = historical.map((s, i) => i === 19 ? { ...s, denominatorKnownAt: "2026-10-01T00:00:00Z" } : s)
    expect(buildMultiplePresets({ metric: "pe", asOf, currency: "USD", shareBasis: basis.shareBasis, shareAsOf: basis.shareAsOf, historical: stale }).historical.preset).toBeNull()
  })

  it("builds consensus only from at least three compatible dated analysts", () => {
    const consensus = { asOf, horizon: 5, basis: "forward" as const, analysts: [
      { analyst: "A", multiple: 8, horizon: 5, basis: "forward" as const, denominator: 2, denominatorAsOf: asOf, targetPrice: 16 },
      { analyst: "B", multiple: 10, horizon: 5, basis: "forward" as const, denominator: 2, denominatorAsOf: asOf, targetPrice: 20 },
      { analyst: "C", multiple: 12, horizon: 5, basis: "forward" as const, denominator: 2, denominatorAsOf: asOf, targetPrice: 24 },
    ] }
    const result = buildMultiplePresets({ metric: "pe", asOf, currency: "USD", shareBasis: basis.shareBasis, shareAsOf: basis.shareAsOf, consensus })
    expect(result.consensus.preset).toMatchObject({ source: "consensus", min: 8, max: 12 })
    expect(result.consensus.analysts).toBe(3)
    const missing = buildMultiplePresets({ metric: "pe", asOf, currency: "USD", shareBasis: basis.shareBasis, shareAsOf: basis.shareAsOf })
    expect(missing.consensus.preset).toBeNull()
    expect(missing.consensus.reason).toBe("missing_consensus")
    expect(missing.presets).toEqual([])
    const mismatch = buildMultiplePresets({ metric: "pe", asOf, currency: "USD", shareBasis: basis.shareBasis, shareAsOf: basis.shareAsOf,
      consensus: { ...consensus, analysts: consensus.analysts.map((a, i) => i === 2 ? { ...a, targetPrice: 25 } : a) } })
    expect(mismatch.consensus.preset).toBeNull()
    expect(mismatch.consensus.reason).toBe("incompatible_consensus")
  })
})

describe("strict boundaries and immutable separation (#67)", () => {
  it("dispatches all five methods without changing model identity", () => {
    const pe = calculateWorkbench({ ...base, method: "pe", perShareBaseline: 2, exitPe: 10 }, context)
    const ps = calculateWorkbench({ ...base, method: "ps", perShareBaseline: 5, exitPs: 2, terminalMultiple: null }, context)
    const earnings = calculateWorkbench({ ...base, method: "earnings", perShareBaseline: 2, exitPe: 10 }, context)
    const dcf = calculateWorkbench({ ...base, method: "dcf", cashFlowBasis: "FCFE", perShareBaseline: 10, horizon: 2, terminalMultiple: 8, exitPe: null, exitPs: null }, context)
    const ddm = calculateWorkbench({ ...base, method: "ddm", dividendBasis: "custom_dividend", perShareBaseline: 2, terminalMode: "growth", terminalGrowth: 0, terminalMultiple: null, exitPe: null, exitPs: null }, context)
    expect([pe.method, ps.method, earnings.method, dcf.method, ddm.method]).toEqual(["pe", "ps", "earnings", "dcf", "ddm"])
    expect(pe.limitations).toContain("exit_price_not_dcf")
    expect(earnings.limitations).toContain("discounted_earnings_proxy_not_cash_flow")
    expect(dcf).not.toHaveProperty("cashFlowBasis")
    expect(ddm).not.toHaveProperty("dividendBasis")
  })

  it("rejects invalid method/basis/vector/terminal/preset combinations", () => {
    const invalid = [
      { method: "pe", perShareBaseline: 2, exitPe: 10, terminalMode: "growth", terminalGrowth: 0 },
      { method: "ps", perShareBaseline: 5, exitPs: 2, terminalMode: "growth", terminalGrowth: 0 },
      { method: "pe", perShareBaseline: 2, exitPe: 0 },
      { method: "pe", perShareBaseline: 2, exitPe: 10, stageGrowth: [1] },
      { method: "pe", perShareBaseline: 2, exitPe: 10, presets: [{ source: "custom", min: 12, max: 8 }] },
      { method: "dcf", perShareBaseline: 10, terminalMode: "growth", terminalGrowth: 10 },
      { method: "ddm", perShareBaseline: 2, terminalMode: "multiple", terminalMultiple: 10 },
      { method: "ps", perShareBaseline: -5, exitPs: 2 },
    ]
    for (const override of invalid) expect(() => validateWorkbenchRequest({ ...base, ...override }, asOf)).toThrow()
  })

  it("keeps DCF/DDM on the #66 engine and leaves review/ledger data untouched", () => {
    const review = Object.freeze({ fairValue: 80, safetyRating: "Original opinion" })
    const request = { ...base, method: "dcf" as const, cashFlowBasis: "FCFE" as const, perShareBaseline: 10, horizon: 2, terminalMultiple: 8, exitPe: null, exitPs: null }
    const before = structuredClone(request)
    const result = calculateWorkbench(request, context)
    const { method: _method, forecast: _forecast, presets: _presets, baselineYear: _baselineYear, exitPe: _exitPe, exitPs: _exitPs, ...cashFlow } = request
    const direct = calculateDcf({ ...cashFlow, model: "dcf", source: { kind: source.kind, label: source.label, asOf: source.asOf, coverageComplete: source.coverageComplete }, terminalMultiple: 8, terminalGrowth: undefined, terminalDiscountRate: undefined }, context)
    expect(result.intrinsicValue).toBeCloseTo(direct.intrinsicValue, 10)
    expect(result.intrinsicValue).toBeCloseTo(83.4710743801653, 8)
    expect(result.method).toBe("dcf")
    expect(result).not.toHaveProperty("fairValue")
    expect(result).not.toHaveProperty("safetyRating")
    expect(result).not.toHaveProperty("ledger")
    expect(request).toEqual(before)
    expect(review).toEqual({ fairValue: 80, safetyRating: "Original opinion" })
    const ddmRequest = { ...base, method: "ddm" as const, dividendBasis: "custom_dividend" as const, perShareBaseline: 2, terminalMode: "growth" as const, terminalGrowth: 0, terminalMultiple: null, exitPe: null, exitPs: null }
    const ddm = calculateWorkbench(ddmRequest, context)
    const { method: _dm, forecast: _df, presets: _dp, baselineYear: _db, exitPe: _de, exitPs: _ds, ...ddmCashFlow } = ddmRequest
    expect(ddm.intrinsicValue).toBeCloseTo(calculateDdm({ ...ddmCashFlow, model: "ddm", source: { kind: source.kind, label: source.label, asOf: source.asOf, coverageComplete: source.coverageComplete }, terminalMultiple: undefined, terminalGrowth: 0, terminalDiscountRate: undefined }, context).intrinsicValue, 10)
  })

  it("does not write forecasts or mutate the request", () => {
    const request = { ...base, method: "pe" as const, perShareBaseline: 2, exitPe: 10 }
    const before = structuredClone(request)
    calculateEarningsMultiple(request, context)
    expect(request).toEqual(before)
    expect((request as unknown as { saved?: boolean }).saved).toBeUndefined()
  })
})