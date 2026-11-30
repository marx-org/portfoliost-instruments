// Real-image numeric proof with literal, original #299 values; no DB/ledger writes.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { calculateDcf, calculateDdm, buildScenarioDefaults } from "../../dist/services/dividend-valuation.js"

const fixture = JSON.parse(readFileSync("test/fixtures/dividend-research/valuation-goldens.json", "utf8"))
const basis = { listingKey: "NYSE::VALUATIONTEST", currency: "USD", shareBasis: "ordinary_common_share", shareAsOf: "2026-11-30" }
const context = { asOf: fixture.asOf }
for (const test of fixture.cases) {
  const { expected, id: _id, ...input } = test
  const scenario = { ...basis, source: { kind: "user", label: "Explicit original test assumptions", asOf: fixture.asOf, coverageComplete: false }, scenario: "base", basis: "TTM", ...input,
    ...(input.model === "dcf" ? { cashFlowBasis: "FCFE" } : { dividendBasis: "custom_dividend" }) }
  const result = input.model === "dcf" ? calculateDcf(scenario, context) : calculateDdm(scenario, context)
  for (const [key, value] of Object.entries(expected)) assert.ok(Math.abs(result[key] - value) < 1e-8, `${test.id}.${key}`)
  assert.equal(result.currency, "USD")
  assert.equal(result.unit, "currency_per_share")
}
assert.equal(buildScenarioDefaults("dcf", { ...basis, value: 10, basis: "TTM", definition: "generic_FCF", asOf: fixture.asOf, source: "Original test evidence", coverageComplete: true }, fixture.asOf).baselineAvailable, false)
console.log("Valuation smoke passed: native DCF/DDM golden sums, horizon/terminal equivalence, vector discounts and unsupported-FCFE default refusal.")
