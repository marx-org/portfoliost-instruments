// Independent numeric expectations on the real image; no provider/ledger writes.
import assert from "node:assert/strict"
import { calculateDividendMetrics, calculateQualityBreakdown } from "../../dist/services/dividend-research-metrics.js"
import { metricInputs } from "./metric-fixture-inputs.mjs"

const input = metricInputs()
const review = Object.freeze({ fairValue: 80, conclusion: "Original overvalued opinion", safetyRating: "Original caution opinion" })
const before = structuredClone({ ...input, review })
const result = calculateDividendMetrics({ ...input, review })
assert.equal(result.ttmYield.value, 10)
assert.equal(result.fcfPayout.value, 50)
assert.equal(result.roce.value, 15)
assert.equal(result.leverage.value, -1)
assert.equal(result.pe.value, 5)
assert.equal(result.forwardEpsPayout.value, 50)
assert.ok(Math.abs(result.chowder.value - 20) < 1e-8)
assert.equal(result.chowder.unit, "percentage_points")
assert.equal(result.quality.value, 95.5)
assert.equal(result.yieldSignal.signal, "higher_yield_band")
assert.deepEqual({ ...input, review }, before)
assert.ok(!Object.hasOwn(result, "fairValue"))

const partial = calculateQualityBreakdown({ fcfPayout: null, dpsCagr: 5, roce: 12, leverage: 1.5, noCut: 7 })
assert.equal(partial.value, null)
assert.ok(Math.abs(partial.coverageWeight - .7) < 1e-8)
console.log("Metric smoke passed: TTM/forward/payout/ROCE/ratios/Chowder, original quality totals, missing-component refusal, separate yield signal and unchanged review.")
