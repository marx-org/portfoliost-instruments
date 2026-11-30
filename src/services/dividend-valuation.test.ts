import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { buildScenarioDefaults, calculateDcf, calculateDdm, calculateValueComparison, discountAnnualFlows, expandAnnualAssumptions, validateValuationScenario, type ScenarioDefaultCandidate } from "./dividend-valuation.js"

const goldens = JSON.parse(readFileSync(new URL("../../test/fixtures/dividend-research/valuation-goldens.json", import.meta.url), "utf8"))
const asOf: string = goldens.asOf
const basis = { listingKey: "NYSE::VALUATIONTEST", currency: "USD", shareBasis: "ordinary_common_share", shareAsOf: "2026-11-30" }
const source = { kind: "user", label: "Explicit original custom per-share model", asOf, coverageComplete: false }
const base = { ...basis, scenario: "base", basis: "TTM", perShareBaseline: 10, horizon: 2, stageGrowth: 0, discountRate: 10,
  source, model: "dcf", cashFlowBasis: "FCFE", terminalMode: "multiple", terminalMultiple: 8 }
const context = { asOf, market: { ...basis, price: 80, asOf } }
type GoldenCase = {
  id: string; model: "dcf" | "ddm"; perShareBaseline: number; horizon: number;
  stageGrowth: number | number[]; discountRate: number | number[]; terminalMode: "growth" | "multiple";
  terminalGrowth?: number; terminalMultiple?: number; expected: Record<string, number>
}

describe("independent cash-flow/DDM goldens (#66)", () => {
  it.each(goldens.cases as GoldenCase[])("$id matches literal discounted sums and terminal value", (test) => {
    const { expected, id: _id, ...input } = test
    const raw = { ...basis, source, scenario: "base", basis: "TTM", ...input,
      ...(input.model === "dcf" ? { cashFlowBasis: "FCFE" } : { dividendBasis: "custom_dividend" }) }
    const result = input.model === "dcf" ? calculateDcf(raw, context) : calculateDdm(raw, context)
    for (const [key, value] of Object.entries(expected)) expect(result[key as keyof typeof result] as number).toBeCloseTo(value as number, 8)
    expect(result.years).toHaveLength(input.horizon)
    expect(result.years[0].yearIndex).toBe(1) // baseline is not a year-zero cash flow
    expect(result.currency).toBe("USD")
    expect(result.unit).toBe("currency_per_share")
    expect(result.methodologyVersion).toBe("pfire-dividend-v1.0")
  })

  it("scenario names do not introduce hidden numerical factors", () => {
    const values = ["optimistic", "base", "pessimistic"].map((scenario) => calculateDcf({ ...base, scenario }, context).intrinsicValue)
    expect(values).toEqual([values[0], values[0], values[0]])
    expect(calculateDcf({ ...base, stageGrowth: 5 }, context).intrinsicValue).not.toBe(values[0])
  })

  it("horizon/rate/growth upper bounds are valid without inventing extra periods", () => {
    const { cashFlowBasis: _basis, terminalMultiple: _multiple, ...ddm } = base
    expect(calculateDdm({ ...ddm, model: "ddm", dividendBasis: "custom_dividend", perShareBaseline: 2, horizon: 30, terminalMode: "growth", terminalGrowth: 0 }, context).intrinsicValue).toBeCloseTo(20, 8)
    expect(calculateDdm({ ...ddm, model: "ddm", dividendBasis: "custom_dividend", perShareBaseline: 2, horizon: 1, stageGrowth: 100, discountRate: 100, terminalMode: "growth", terminalGrowth: 20 }, context).intrinsicValue).toBeCloseTo(5, 8)
  })

  it("variable growth is a product and every annual PV is disclosed", () => {
    const result = calculateDcf({ ...base, stageGrowth: [10, -10] }, context)
    expect(result.years.map((y) => y.flow)).toEqual([11, 9.9])
    expect(result.years[0].discountFactor).toBeCloseTo(1.1)
    expect(result.years[1].discountFactor).toBeCloseTo(1.21)
    expect(result.years.reduce((sum, y) => sum + y.presentValue, 0)).toBe(result.presentValueFlows)
  })
})

describe("strict assumption and basis validation", () => {
  it("bounds direct helper allocation even without scenario validation", () => {
    for (const horizon of [-1, 0, 1.5, 31, 1e9, NaN, Infinity]) {
      expect(() => expandAnnualAssumptions(10, horizon)).toThrow()
    }
    expect(expandAnnualAssumptions(10, 30)).toHaveLength(30)
    expect(() => expandAnnualAssumptions([10, 20], 1)).toThrow()
    expect(() => expandAnnualAssumptions([NaN], 1)).toThrow()
    expect(() => discountAnnualFlows(10, Array(31).fill(0), Array(31).fill(10))).toThrow()
    expect(() => discountAnnualFlows(10, [0, 0], [10])).toThrow()
  })
  const invalid = [
    { perShareBaseline: 0 }, { perShareBaseline: -1 }, { perShareBaseline: NaN }, { perShareBaseline: Infinity },
    { horizon: 0 }, { horizon: 31 }, { horizon: 1.5 },
    { stageGrowth: -100 }, { stageGrowth: 100.001 }, { stageGrowth: [1] },
    { discountRate: 0 }, { discountRate: 100.001 }, { discountRate: [10] },
    { terminalMultiple: 0 }, { terminalMultiple: 1001 }, { cashFlowBasis: "generic_FCF" },
    { currency: null }, { shareBasis: "" }, { shareAsOf: "2027-01-01" },
    { source: { ...source, asOf: "2027-01-01T00:00:00Z" } },
    { model: "earnings" }, { saveForecasts: true }, { debtAdjustment: 20 }, { buybacks: 10 },
  ]
  it.each(invalid)("rejects invalid/unsupported input %j", (override) => {
    expect(() => validateValuationScenario({ ...base, ...override }, asOf)).toThrow()
  })

  it("perpetuity requires r > g and explicit terminal rate with a variable vector", () => {
    const { terminalMultiple: _multiple, ...growthBase } = base
    for (const terminalGrowth of [10, 11]) expect(() => calculateDcf({ ...growthBase, terminalMode: "growth", terminalGrowth }, context)).toThrow()
    expect(() => calculateDcf({ ...growthBase, terminalMode: "growth", terminalGrowth: 0, discountRate: [10, 20] }, context)).toThrow()
    expect(calculateDcf({ ...growthBase, terminalMode: "growth", terminalGrowth: 0, discountRate: [10, 20], terminalDiscountRate: 10 }, context).intrinsicValue).toBeCloseTo(92.4242424242424, 8)
  })

  it("DDM is dividend perpetuity, not cash-flow or exit-multiple substitution", () => {
    const { cashFlowBasis: _basis, ...ddm } = base
    expect(() => calculateDdm({ ...ddm, model: "ddm", dividendBasis: "custom_dividend" }, context)).toThrow()
    expect(() => calculateDdm(base, context)).toThrow()
    expect(() => calculateDcf({ ...base, source: { ...source, kind: "provider", coverageComplete: false } }, context)).toThrow()
  })

  it("non-finite calculated terminal values are refused", () => {
    const { terminalMultiple: _multiple, ...growthBase } = base
    expect(() => calculateDcf({ ...growthBase, terminalMode: "growth", terminalGrowth: 0, discountRate: 1e-310 }, context)).toThrow()
  })
})

describe("native comparison and opinion separation", () => {
  it("keeps upside and margin-of-safety denominators distinct, without clamping", () => {
    expect(calculateValueComparison(100, basis, context.market, asOf)).toMatchObject({ upside: 25, marginOfSafety: 20 })
    expect(calculateValueComparison(60, basis, context.market, asOf)).toMatchObject({ upside: -25, marginOfSafety: expect.closeTo(-33.3333333333333) })
    expect(calculateValueComparison(0, basis, context.market, asOf)).toMatchObject({ upside: -100, marginOfSafety: null })
  })

  it("listing/currency/share/time mismatches disable comparison, not native valuation", () => {
    for (const override of [{ listingKey: "XETRA::VALUATIONTEST" }, { currency: "EUR" }, { shareBasis: "ADR" }, { shareAsOf: "2025-01-01" }, { asOf: "2027-01-01T00:00:00Z" }]) {
      const result = calculateDcf(base, { ...context, market: { ...context.market, ...override } })
      expect(result.intrinsicValue).toBeCloseTo(83.4710743801653, 8)
      expect(result.currency).toBe("USD")
      expect(result.comparison.upside).toBeNull()
    }
  })

  it("model requests/results are ephemeral and cannot overwrite review opinions", () => {
    const before = structuredClone(base), review = Object.freeze({ fairValue: 80, safetyRating: "Original opinion" })
    const result = calculateDcf(base, context)
    expect(base).toEqual(before)
    expect(result.intrinsicValue).not.toBe(review.fairValue)
    expect(review).toEqual({ fairValue: 80, safetyRating: "Original opinion" })
    expect(result).not.toHaveProperty("safetyRating")
    expect(result).not.toHaveProperty("ledger")
  })
})

describe("evidenced defaults, never guessed forecasts", () => {
  const candidate: ScenarioDefaultCandidate = { ...basis, value: 10, definition: "FCFE", basis: "TTM", source: "Original FCFE evidence", asOf, coverageComplete: true }
  it("unknown/generic FCFE, missing coverage/currency and last-payment DDM do not autofill", () => {
    expect(buildScenarioDefaults("dcf", { ...candidate, definition: "generic_FCF" }, asOf)).toMatchObject({ baselineAvailable: false, perShareBaseline: null, reason: "unsupported_fcfe" })
    expect(buildScenarioDefaults("dcf", { ...candidate, coverageComplete: false }, asOf).baselineAvailable).toBe(false)
    expect(buildScenarioDefaults("dcf", { ...candidate, currency: null }, asOf).baselineAvailable).toBe(false)
    expect(buildScenarioDefaults("ddm", { ...candidate, definition: "last_payment" }, asOf).baselineAvailable).toBe(false)
  })
  it("supported baseline fills only evidenced values, not discount/growth guesses", () => {
    expect(buildScenarioDefaults("dcf", candidate, asOf)).toMatchObject({ baselineAvailable: true, perShareBaseline: 10, horizon: 5, discountRate: null, stageGrowth: null, computeAvailable: false })
    expect(buildScenarioDefaults("ddm", { ...candidate, value: 2, definition: "confirmed_forward_annual", basis: "forward" }, asOf)).toMatchObject({ baselineAvailable: true, perShareBaseline: 2 })
  })
  it("an unknown valuation clock or listing does not produce available defaults", () => {
    expect(buildScenarioDefaults("dcf", candidate, "invalid").baselineAvailable).toBe(false)
    expect(buildScenarioDefaults("dcf", { ...candidate, listingKey: "" }, asOf).baselineAvailable).toBe(false)
  })
})
