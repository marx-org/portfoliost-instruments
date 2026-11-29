import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { annualRegularDps, calculateComparableRatio, calculateDividendMetrics, calculateDividendStreaks, calculateGrowthCoverage, calculateQualityBreakdown, calculateRoce, calculateWeissStyleSignal, classifyQualityEvidence, linearQuantile, qualityComponent, type AnnualObservation, type DividendMetricsInput, type Fact, type YieldSample } from "./dividend-research-metrics.js"
import { buildDividendYearSeries, type DividendObservation } from "./dividend-research-series.js"

const data = JSON.parse(readFileSync(new URL("../../test/fixtures/dividend-research/metric-inputs.json", import.meta.url), "utf8"))
const asOf: string = data.asOf, day = asOf.slice(0, 10)
function fact(value: number | null, extra: Partial<Fact> = {}): Fact {
  return { value, currency: "USD", basis: "annual", periodEnd: "2025-12-31", knownAt: data.knownAt, source: data.source,
    coverageComplete: true, shareBasis: "ordinary_common_share", shareAsOf: day, shareComparable: true, ...extra }
}
function annual(values: (number | null)[], basis = "regular_paid_annual_dps"): AnnualObservation[] {
  return values.map((value, i) => ({ year: 2020 + i, periodEnd: `${2020 + i}-12-31`, value, currency: "USD", basis, complete: true,
    source: data.source, knownAt: data.knownAt, shareAsOf: `${2020 + i}-12-31`, shareComparable: true }))
}
function history(): YieldSample[] {
  return Array.from({ length: 60 }, (_, i) => ({ date: new Date(Date.UTC(2021, i + 1, 0)).toISOString().slice(0, 10), yieldPercent: i < 20 ? 1 : i < 40 ? 2 : 3,
    currency: "USD", complete: true, basis: "point_in_time" }))
}
function inputs(): DividendMetricsInput {
  return { asOf, price: fact(20, { basis: "market", periodEnd: day, knownAt: asOf }), paidTtmDps: fact(2, { basis: "paid_regular_TTM", periodEnd: day, knownAt: asOf }),
    annualDps: annual(data.dps), annualRevenue: annual(data.revenue, "annual_revenue"), annualEps: annual(data.eps, "annual_diluted_eps"), splits: [], splitsComplete: true,
    financial: { cashDividends: fact(20), paidPeriodDps: fact(2), fcf: fact(40), eps: fact(4), fcfPerShare: fact(4), salesPerShare: fact(10), ebit: fact(30),
      openingAssets: fact(250, { periodEnd: "2024-12-31" }), openingLiabilities: fact(70, { periodEnd: "2024-12-31" }), closingAssets: fact(300), closingLiabilities: fact(80),
      interestDebt: fact(20), cash: fact(30), ebitda: fact(10) },
    forward: { confirmedAnnual: true, dps: fact(1, { basis: "forward_annual", periodEnd: "2027-12-31" }), eps: fact(2, { basis: "forward_annual", periodEnd: "2027-12-31" }),
      fcfPerShare: fact(2.5, { basis: "forward_annual", periodEnd: "2027-12-31" }) }, yieldHistory: history(), commonEquity: true }
}

describe("growth and streak coverage (#65)", () => {
  it("six complete annual levels produce 10%, not a shorter-window approximation", () => {
    expect(calculateGrowthCoverage(annual(data.dps), { asOf, perShare: true, splitsComplete: true }).value).toBeCloseTo(10, 8)
    expect(calculateGrowthCoverage(annual([1, 1.01, 1.02, 1.03, 1.04, 1.05]), { asOf, perShare: true, splitsComplete: true }).value).toBeCloseTo(.9805797673485328, 8)
    expect(calculateGrowthCoverage(annual(data.dps).slice(1), { asOf }).value).toBeNull()
  })

  it("gap, loss, zero, unknown basis/currency/publication and incomplete closed year are unavailable", () => {
    for (const mutate of [
      (r: AnnualObservation[]) => { r[2].year = 2019 },
      (r: AnnualObservation[]) => { r[2].value = -1 },
      (r: AnnualObservation[]) => { r[5].value = 0 },
      (r: AnnualObservation[]) => { r[3].currency = "EUR" },
      (r: AnnualObservation[]) => { r[5].complete = false },
      (r: AnnualObservation[]) => { r[5].knownAt = "2027-01-01T00:00:00Z" },
    ]) { const r = annual(data.dps); mutate(r); expect(calculateGrowthCoverage(r, { asOf }).value).toBeNull() }
  })

  it("YTD is excluded, a flat year extends no-cut but resets increasing, and a suspension resets both", () => {
    const r = annual([1, 1.1, 1.1, 1.2, 1.2, 1.3, .1]); r[6].ytd = true
    expect(calculateDividendStreaks(r, { asOf, splits: [], splitsComplete: true })).toMatchObject({ noCut: { value: 5 }, increasing: { value: 1 } })
    const suspended = annual([1, 1.2, 0])
    expect(calculateDividendStreaks(suspended, { asOf, splits: [], splitsComplete: true })).toMatchObject({ noCut: { value: 0 }, increasing: { value: 0 } })
  })

  it("a gap limits known comparisons, not an invented zero record", () => {
    const r = annual([1, null, 1.2, 1.3])
    const result = calculateDividendStreaks(r, { asOf, splits: [], splitsComplete: true })
    expect(result.noCut).toMatchObject({ value: 1, status: "partial", coverage: { limited: true } })
  })

  it("split-normalized old annual values are flat, not a cut", () => {
    const r = annual([2, 2, 2, 1, 1, 1]), opts = { asOf, splits: [{ date: "2023-01-01", newSharesPerOldShare: 2 }], splitsComplete: true }
    expect(calculateGrowthCoverage(r, { ...opts, perShare: true }).value).toBeCloseTo(0)
    expect(calculateDividendStreaks(r, opts)).toMatchObject({ noCut: { value: 5 }, increasing: { value: 0 } })
    expect(calculateGrowthCoverage(r, { ...opts, perShare: true, splitsComplete: false }).value).toBeNull()
  })
})

describe("comparable metrics and original review separation (#65)", () => {
  it("computes independent payout/ROCE/P-E/price-FCF/Chowder examples with explicit units", () => {
    const out = calculateDividendMetrics(inputs())
    expect(out.ttmDps).toMatchObject({ value: 2, currency: "USD", unit: "currency_per_share" })
    expect(out.ttmYield.value).toBe(10)
    expect(out.forwardYield.value).toBe(5)
    expect(out.forwardEpsPayout.value).toBe(50)
    expect(out.forwardFcfPayout.value).toBe(40)
    expect(out.fcfPayout.value).toBe(50)
    expect(out.epsPayout.value).toBe(50)
    expect(out.roce.value).toBe(15) // EBIT30 / average CE200
    expect(out.leverage.value).toBe(-1) // (debt20 - cash30) / EBITDA10
    expect(out.pe.value).toBe(5)
    expect(out.priceFcf.value).toBe(5)
    expect(out.forwardPe.value).toBe(10)
    expect(out.chowder.value).toBeCloseTo(20, 8)
    expect(out.chowder.unit).toBe("percentage_points")
    expect(out.quality.value).toBe(95.5) // 30+20+20+15+10.5; no rescaling
  })

  it("does not infer a forward annual rate from a latest payment", () => {
    const input = inputs(); input.forward = { confirmedAnnual: false, dps: fact(5) }
    expect(calculateDividendMetrics(input).forwardYield.value).toBeNull()
  })

  it("loss/zero EPS and negative FCF disable ratios; positive sales P/S remains valid", () => {
    const input = inputs(); input.financial.eps!.value = -1; input.financial.fcf!.value = -10
    const out = calculateDividendMetrics(input)
    expect(out.pe.value).toBeNull()
    expect(out.epsPayout.value).toBeNull()
    expect(out.fcfPayout.value).toBeNull()
    expect(out.priceSales.value).toBe(2)
    input.financial.eps!.value = 0
    expect(calculateDividendMetrics(input).pe.value).toBeNull()
  })

  it("cross-currency and incompatible share/period inputs cannot yield a ratio", () => {
    expect(calculateComparableRatio(fact(2, { currency: "EUR" }), fact(4), { asOf, definition: "payout" }).value).toBeNull()
    expect(calculateComparableRatio(fact(2, { shareAsOf: "2025-12-31" }), fact(4), { asOf, definition: "payout", perShare: true }).value).toBeNull()
    expect(calculateComparableRatio(fact(2, { periodEnd: "2024-12-31" }), fact(4), { asOf, definition: "payout" }).value).toBeNull()
  })

  it("unknown TTM coverage is not zero, while evidenced suspension is zero", () => {
    const input = inputs(); input.paidTtmDps!.coverageComplete = false
    const missing = calculateDividendMetrics(input)
    expect(missing.ttmYield.value).toBeNull()
    expect(missing.quality.reason).toBe("incomplete_coverage")
    input.paidTtmDps!.coverageComplete = true; input.paidTtmDps!.value = 0
    const zero = calculateDividendMetrics(input)
    expect(zero.ttmYield.value).toBe(0)
    expect(zero.quality.value).toBeNull()
  })

  it("does not use ROE as a ROCE substitute and rejects unknown opening capital", () => {
    expect(calculateRoce({ ebit: fact(30), closingAssets: fact(300), closingLiabilities: fact(80) }, asOf).value).toBeNull()
    const f = inputs().financial; f.ebit!.value = -20
    expect(calculateRoce(f, asOf).value).toBe(-10)
  })

  it("later/unknown publications and stale market observations remain unavailable", () => {
    const input = inputs(); input.price!.knownAt = "2027-01-01T00:00:00Z"
    expect(calculateDividendMetrics(input).ttmYield.value).toBeNull()
    input.price!.knownAt = asOf; input.price!.periodEnd = "2026-01-01"
    expect(calculateDividendMetrics(input).pe.value).toBeNull()
  })

  it("unreviewed/unsupported applicability cannot produce a recommendation or change frozen opinions", () => {
    const review = Object.freeze({ safetyScore: 30, safetyRating: "Original review opinion", fairValue: 80, conclusion: "Overvalued", reviewedAt: "2025-10-31" })
    const input = { ...inputs(), review }
    const original = structuredClone(input)
    const out = calculateDividendMetrics(input)
    expect(input).toEqual(original)
    expect(out).not.toHaveProperty("fairValue")
    expect(out).not.toHaveProperty("safetyScore")
    expect(out.yieldSignal.signal).toBe("higher_yield_band")
    input.commonEquity = false
    expect(calculateDividendMetrics(input).quality).toMatchObject({ value: null, reason: "not_applicable" })
    input.commonEquity = null
    expect(calculateDividendMetrics(input).quality).toMatchObject({ value: null, reason: "unknown_applicability" })
  })
})

describe("original quality thresholds (#299 worked examples)", () => {
  const cases = [
    ["fcfPayout", 60, 100], ["fcfPayout", 60.0001, 70], ["fcfPayout", 80, 70], ["fcfPayout", 80.0001, 40], ["fcfPayout", 100, 40], ["fcfPayout", 100.0001, 0],
    ["dpsCagr", 8, 100], ["dpsCagr", 7.9999, 70], ["dpsCagr", 4, 70], ["dpsCagr", 3.9999, 40], ["dpsCagr", 0, 40], ["dpsCagr", -1, 0],
    ["roce", 15, 100], ["roce", 14.9999, 70], ["roce", 10, 70], ["roce", 9.9999, 40], ["roce", 5, 40], ["roce", 4.9999, 0],
    ["leverage", -1, 100], ["leverage", 1, 100], ["leverage", 1.0001, 70], ["leverage", 2, 70], ["leverage", 2.0001, 40], ["leverage", 3, 40], ["leverage", 3.0001, 0],
    ["noCut", 10, 100], ["noCut", 9, 70], ["noCut", 5, 70], ["noCut", 4, 40], ["noCut", 1, 40], ["noCut", 0, 0],
  ] as const
  it.each(cases)("%s %s yields %s points", (key, value, expected) => { expect(qualityComponent(key, value)).toBe(expected) })
  it("independent 79-point example and missing component without reweighting", () => {
    const raw = { fcfPayout: 55, dpsCagr: 5, roce: 12, leverage: 1.5, noCut: 7 }
    expect(calculateQualityBreakdown(raw)).toMatchObject({ value: 79, classification: "mixed_evidence", coverageWeight: 1 })
    const partial = calculateQualityBreakdown({ ...raw, fcfPayout: null })
    expect(partial.value).toBeNull()
    expect(partial.coverageWeight).toBeCloseTo(.7)
    expect(partial.components[0].score).toBeNull()
  })
  it("non-finite/fractional/negative invalid components are unavailable", () => {
    expect(qualityComponent("noCut", 5.5)).toBeNull()
    expect(qualityComponent("fcfPayout", -1)).toBeNull()
    expect(qualityComponent("roce", Infinity)).toBeNull()
  })
  it.each([[80, "strong_evidence"], [79.9999, "mixed_evidence"], [60, "mixed_evidence"], [59.9999, "weak_evidence"]] as const)("classification boundary %s is %s", (score, expected) => {
    expect(classifyQualityEvidence(score)).toBe(expected)
  })
  it("invalid overall scores are unavailable, not clamped", () => {
    for (const score of [null, -1, 101, NaN, Infinity]) expect(classifyQualityEvidence(score)).toBeNull()
  })
})

describe("historical yield quantiles and signal", () => {
  it("linear quantiles match independent [1,2,3,4] interpolation", () => {
    expect([.25, .5, .75].map((p) => linearQuantile([4, 1, 3, 2], p))).toEqual([1.75, 2.5, 3.25])
    expect(linearQuantile([1, 2], NaN)).toBeNull()
  })
  it("requires 60 consecutive month-ends and keeps boundary ties within band", () => {
    const opts = { asOf, currency: "USD" }
    expect(calculateWeissStyleSignal(history(), 3, opts)).toMatchObject({ signal: "within_band", lower: 1, median: 2, upper: 3, observations: 60, fromDate: "2021-01-31", toDate: "2025-12-31" })
    expect(calculateWeissStyleSignal(history(), 4, opts).signal).toBe("higher_yield_band")
    expect(calculateWeissStyleSignal(history(), .5, opts).signal).toBe("lower_yield_band")
    expect(calculateWeissStyleSignal(history().slice(1), 4, opts).signal).toBeNull()
  })
  it("gap, reconstructed, missing currency/current yield and malformed dates do not become bands", () => {
    const opts = { asOf, currency: "USD" }
    const gap = history(); gap.splice(40, 1)
    expect(calculateWeissStyleSignal(gap, 4, opts).signal).toBeNull()
    const reconstructed = history(); reconstructed[40].basis = "reconstructed"
    expect(calculateWeissStyleSignal(reconstructed, 4, opts).signal).toBeNull()
    expect(calculateWeissStyleSignal(history(), null, opts).signal).toBeNull()
    expect(calculateWeissStyleSignal(history(), 4, { ...opts, currency: "EUR" }).signal).toBeNull()
    expect(calculateWeissStyleSignal([{ ...history()[0], date: "invalid" }], 4, opts).signal).toBeNull()
  })
})

it("annual metric adapter uses only paid regular amounts, not specials/forecasts", () => {
  const event = (amount: number, type: DividendObservation["type"], paymentDate: string): DividendObservation => ({ exDate: paymentDate, paymentDate, declarationDate: null,
    amount, currency: "USD", type, status: "paid", knownAt: data.knownAt, adjustment: "raw", adjustmentAsOf: null, provider: "original", fetchedAt: data.knownAt })
  const periods = buildDividendYearSeries([event(1, "regular", "2025-01-01"), event(5, "special", "2025-02-01")], { asOf: day, splitsComplete: true,
    coverage: [{ start: "2025-01-01", end: "2025-12-31", currency: "USD", paidComplete: true, typeComplete: true, source: "Original complete coverage" }] })
  expect(annualRegularDps(periods, {}, data.knownAt)[0].value).toBe(1)
})
