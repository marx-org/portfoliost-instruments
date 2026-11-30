// Real-image numeric proof with literal, original #299/#67 values; no DB/ledger writes.
import assert from "node:assert/strict"
import {
  buildForecastScenarios,
  buildMultiplePresets,
  calculateDiscountedEarnings,
  calculateEarningsMultiple,
  calculateRevenueMultiple,
  calculateWorkbench,
} from "../../dist/services/valuation-workbench.js"

const asOf = "2026-11-30T00:00:00Z"
const basis = { listingKey: "NYSE::WORKBENCHTEST", currency: "USD", shareBasis: "ordinary_common_share", shareAsOf: "2026-11-30" }
const source = { kind: "user", label: "Explicit original test assumptions", url: null, asOf, coverageComplete: false }
const base = { ...basis, source, scenario: "base", basis: "TTM", horizon: 5, stageGrowth: 0, discountRate: 10,
  terminalMode: "multiple", terminalMultiple: 10, terminalGrowth: null, terminalDiscountRate: null,
  exitPe: null, exitPs: null, presets: [], forecast: [], baselineYear: 2025 }
const context = { asOf, market: { ...basis, price: 10, asOf } }

const pe = calculateEarningsMultiple({ ...base, method: "pe", perShareBaseline: 2, exitPe: 10 }, context)
assert.ok(Math.abs(pe.futurePrice - 20) < 1e-10)
assert.ok(Math.abs(pe.presentValueTerminal - 12.4184264611831) < 1e-10)
assert.ok(Math.abs(pe.priceReturn.cagr - 14.8698354997) < 1e-8)

const ps = calculateRevenueMultiple({ ...base, method: "ps", perShareBaseline: 5, exitPs: 2, terminalMultiple: null }, context)
assert.ok(Math.abs(ps.futurePrice - 10) < 1e-10)
assert.ok(Math.abs(ps.presentValueTerminal - 6.20921323058155) < 1e-10)

const earnings = calculateDiscountedEarnings({ ...base, method: "earnings", perShareBaseline: 2, exitPe: 10 }, context)
assert.ok(Math.abs(earnings.presentValueFlows - 7.5815735388169) < 1e-10)
assert.ok(Math.abs(earnings.presentValueTerminal - 12.4184264611831) < 1e-10)
assert.ok(Math.abs(earnings.intrinsicValue - 20) < 1e-10)
assert.ok(earnings.limitations.includes("discounted_earnings_proxy_not_cash_flow"))

const baseline = { year: 2025, revenue: 100, netIncome: 10, eps: 1, salesPerShare: 10, dilutedShares: 10 }
const path = { mode: "revenue", revenueGrowth: 10, margin: 10, dilutedShares: [10, 20] }
const grid = buildForecastScenarios({ ...basis, asOf, baseline, horizon: 2,
  paths: { optimistic: path, base: path, pessimistic: path } })
assert.equal(grid.scenarios.base[0].source, "model")
assert.ok(Math.abs(grid.scenarios.base[0].revenue - 110) < 1e-10)
assert.ok(Math.abs(grid.scenarios.base[1].eps - 0.605) < 1e-10)
assert.deepEqual(grid.scenarios.optimistic, grid.scenarios.base)

const dates = ["2021-12-31", "2022-03-31", "2022-06-30", "2022-09-30", "2022-12-31",
  "2023-03-31", "2023-06-30", "2023-09-30", "2023-12-31", "2024-03-31", "2024-06-30", "2024-09-30",
  "2024-12-31", "2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31", "2026-03-31", "2026-06-30", "2026-09-30"]
const presets = buildMultiplePresets({ metric: "pe", asOf, currency: "USD", shareBasis: basis.shareBasis, shareAsOf: basis.shareAsOf,
  historical: dates.map((date) => ({ date, price: 10, earningsPerShare: 1, denominatorKnownAt: date })) })
assert.equal(presets.historical.preset.min, 10)
assert.equal(presets.historical.preset.max, 10)
assert.equal(presets.historical.observations, 20)
assert.equal(presets.consensus.preset, null)

const dcf = calculateWorkbench({ ...base, method: "dcf", cashFlowBasis: "FCFE", perShareBaseline: 10, horizon: 2, terminalMultiple: 8, exitPe: null, exitPs: null }, context)
assert.ok(Math.abs(dcf.intrinsicValue - 83.4710743801653) < 1e-8)
assert.equal(dcf.method, "dcf")
assert.equal(dcf.priceReturn.label, "terminal_price_proxy_appreciation_excluding_dividends")
console.log("Workbench smoke passed: P/E 20, P/S 10, discounted-earnings 20, explicit forecast provenance, 20-quarter presets and unchanged native DCF.")