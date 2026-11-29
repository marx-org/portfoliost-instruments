/** Original, pure issuer metrics (#65). No provider/DB/ledger or review mutation. */
import { DIVIDEND_METHODOLOGY } from "./dividend-research-methodology.js"
import { isoDate, type DividendPeriodResult, type SplitObservation, type YearRange } from "./dividend-research-series.js"

export interface Metric {
  value: number | null
  unit: "percent" | "ratio" | "count" | "currency_per_share" | "percentage_points"
  status: "available" | "partial" | "unavailable"
  reason: string | null
  definition: string
  methodologyVersion: string
  currency?: string | null
  asOf?: string
  sources?: string[]
  coverage?: { observations: number; required?: number; fromYear?: number; toYear?: number; missingYears?: number[]; limited?: boolean }
}
export interface Fact {
  value: number | null
  currency: string | null
  basis: "market" | "annual" | "TTM" | "forward_annual" | "paid_regular_TTM"
  periodEnd: string | null
  knownAt: string | null
  source: string | null
  coverageComplete: boolean
  shareBasis: string | null
  shareAsOf: string | null
  shareComparable: boolean
}
export interface AnnualObservation {
  year: number | null
  periodEnd: string
  value: number | null
  currency: string | null
  basis: string
  complete: boolean
  ytd?: boolean
  source: string | null
  knownAt: string | null
  shareAsOf?: string | null
  shareComparable?: boolean
}
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const present = (s: string | null | undefined): s is string => typeof s === "string" && s.trim().length > 0
const ccy = (s: string | null): s is string => typeof s === "string" && /^[A-Z]{3}$/.test(s)
function evaluationTime(asOf: string) {
  if (!isoDate(asOf)) throw new Error("Invalid metric asOf")
  const time = Date.parse(asOf.length === 10 ? `${asOf}T23:59:59.999Z` : asOf)
  if (!Number.isFinite(time)) throw new Error("Invalid metric asOf")
  return time
}
function metric(value: number | null, unit: Metric["unit"], definition: string, reason: string | null = null): Metric {
  return { value: finite(value) ? value : null, unit, definition, status: finite(value) ? "available" : "unavailable", reason: finite(value) ? null : reason ?? "non_finite_value", methodologyVersion: DIVIDEND_METHODOLOGY }
}
function factFailure(f: Fact | null | undefined, asOf: string) {
  if (!f || !finite(f.value)) return "missing_input"
  if (f.coverageComplete !== true || !present(f.source)) return "incomplete_coverage"
  if (!knownBy(f.knownAt, asOf)) return "missing_publication_time"
  if (f.basis !== "forward_annual" && f.periodEnd && f.periodEnd > isoDate(asOf)!) return "future_period"
  if (f.basis === "market" && (!f.periodEnd || !isoDate(f.periodEnd) || (Date.parse(isoDate(asOf)!) - Date.parse(f.periodEnd)) / 86400000 > 7)) return "missing_price"
  return null
}
function knownBy(value: string | null, asOf: string) {
  if (!value || !isoDate(value)) return false
  const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(value)
  if (!dayOnly && !/(Z|[+-]\d{2}:\d{2})$/.test(value)) return false
  const time = Date.parse(dayOnly ? `${value}T23:59:59.999Z` : value)
  return Number.isFinite(time) && time <= evaluationTime(asOf)
}

/** Comparable ratios; no FX rate guesses and no mismatched per-share scales. */
export function calculateComparableRatio(n: Fact | null | undefined, d: Fact | null | undefined, opts: { asOf: string; definition: string; percent?: boolean; matchPeriod?: boolean; perShare?: boolean; nonnegativeNumerator?: boolean }): Metric {
  const unit = opts.percent ? "percent" : "ratio"
  const failure = factFailure(n, opts.asOf) ?? factFailure(d, opts.asOf)
  if (failure) return metric(null, unit, opts.definition, failure)
  if (!ccy(n!.currency) || n!.currency !== d!.currency) return metric(null, unit, opts.definition, "incompatible_currency")
  if (opts.matchPeriod !== false && (!n!.periodEnd || n!.periodEnd !== d!.periodEnd || n!.basis !== d!.basis)) return metric(null, unit, opts.definition, "incompatible_period")
  if (opts.perShare && (n!.shareComparable !== true || d!.shareComparable !== true || !present(n!.shareBasis) || n!.shareBasis !== d!.shareBasis || !isoDate(n!.shareAsOf) || n!.shareAsOf !== d!.shareAsOf || n!.shareAsOf! > isoDate(opts.asOf)!)) return metric(null, unit, opts.definition, "unknown_share_basis")
  if (d!.value! <= 0) return metric(null, unit, opts.definition, "nonpositive_denominator")
  if (opts.nonnegativeNumerator && n!.value! < 0) return metric(null, unit, opts.definition, "invalid_sign")
  return { ...metric((opts.percent ? 100 : 1) * n!.value! / d!.value!, unit, opts.definition), asOf: opts.asOf, sources: [n!.source!, d!.source!] }
}

function annualRows(rows: AnnualObservation[], asOf: string) {
  const date = isoDate(asOf)!
  return rows.filter((r) => !r.ytd && r.periodEnd <= date).sort((a, b) => (a.year ?? 0) - (b.year ?? 0))
}
function normalizeAnnual(rows: AnnualObservation[], asOf: string, perShare: boolean, splits: SplitObservation[], splitsComplete: boolean) {
  const date = isoDate(asOf)!
  if (!perShare) return rows.map((r) => r.value)
  if (splitsComplete !== true || splits.some((s) => !isoDate(s.date) || !finite(s.newSharesPerOldShare) || s.newSharesPerOldShare <= 0)) return null
  return rows.map((r) => {
    if (r.shareComparable !== true || !r.shareAsOf || !isoDate(r.shareAsOf) || r.shareAsOf < r.periodEnd || r.shareAsOf > date || !finite(r.value)) return null
    const factor = splits.filter((s) => s.date > r.shareAsOf! && s.date <= date).reduce((n, s) => n * s.newSharesPerOldShare, 1)
    const value = r.value / factor
    return finite(value) ? value : null
  })
}
function annualFailure(rows: AnnualObservation[], asOf: string) {
  if (rows.some((r) => r.year === null || !Number.isInteger(r.year) || !isoDate(r.periodEnd))) return "unknown_fiscal_period"
  if (new Set(rows.map((r) => r.year)).size !== rows.length) return "incompatible_period"
  if (rows.some((r) => r.complete !== true || !present(r.source) || !finite(r.value))) return "incomplete_coverage"
  if (rows.some((r) => !knownBy(r.knownAt, asOf))) return "missing_publication_time"
  if (rows.some((r) => !ccy(r.currency)) || new Set(rows.map((r) => r.currency)).size !== 1) return "incompatible_currency"
  if (rows.some((r) => !present(r.basis)) || new Set(rows.map((r) => r.basis)).size !== 1) return "incompatible_basis"
  return null
}

export function calculateGrowthCoverage(rows: AnnualObservation[], opts: { asOf: string; perShare?: boolean; splits?: SplitObservation[]; splitsComplete?: boolean; definition?: string }): Metric {
  evaluationTime(opts.asOf)
  const definition = opts.definition ?? "five_year_cagr", eligible = annualRows(rows, opts.asOf)
  if (rows.some((r) => !r.ytd && !isoDate(r.periodEnd))) return metric(null, "percent", definition, "unknown_fiscal_period")
  if (eligible.some((r) => r.year === null || !Number.isInteger(r.year))) return metric(null, "percent", definition, "unknown_fiscal_period")
  const latest = eligible.at(-1)?.year
  if (latest === undefined) return { ...metric(null, "percent", definition, "incomplete_coverage"), coverage: { observations: 0, required: 6 } }
  if (latest === null) return metric(null, "percent", definition, "unknown_fiscal_period")
  const selected = eligible.filter((r) => r.year! >= latest - 5)
  const years = new Set(selected.map((r) => r.year))
  const missingYears = Array.from({ length: 6 }, (_, i) => latest - 5 + i).filter((y) => !years.has(y))
  const coverage = { observations: selected.length, required: 6, fromYear: latest - 5, toYear: latest, missingYears }
  const unavailable = (reason: string) => ({ ...metric(null, "percent", definition, reason), coverage, asOf: opts.asOf })
  if (selected.length !== 6 || missingYears.length) return unavailable("incomplete_coverage")
  const failure = annualFailure(selected, opts.asOf)
  if (failure) return unavailable(failure)
  const values = normalizeAnnual(selected, opts.asOf, opts.perShare === true, opts.splits ?? [], opts.splitsComplete === true)
  if (!values || values.some((v) => v === null)) return unavailable("unknown_share_basis")
  if (values.some((v) => v! <= 0)) return unavailable("nonpositive_input")
  return { ...metric(100 * ((values[5]! / values[0]!) ** .2 - 1), "percent", definition), coverage, asOf: opts.asOf, sources: selected.map((r) => r.source!) }
}

export function calculateDividendStreaks(rows: AnnualObservation[], opts: { asOf: string; splits: SplitObservation[]; splitsComplete: boolean }) {
  evaluationTime(opts.asOf)
  const eligible = annualRows(rows, opts.asOf), values = normalizeAnnual(eligible, opts.asOf, true, opts.splits, opts.splitsComplete)
  const run = (growth: boolean) => {
    const definition = growth ? "observed_increasing_dps_comparisons" : "observed_no_cut_dps_comparisons"
    if (!values || !eligible.length) return metric(null, "count", definition, "unknown_share_basis")
    let count = 0, limited = false
    for (let i = eligible.length - 1; i >= 0; i--) {
      const current = eligible[i], currentValue = values[i]
      if (current.complete !== true || !present(current.source) || !knownBy(current.knownAt, opts.asOf) || !ccy(current.currency) || !present(current.basis) || currentValue === null || currentValue < 0) { limited = true; break }
      if (currentValue === 0) break // evidenced suspension, not a missing year
      if (i === 0) { if (count === 0) limited = true; break }
      const previous = eligible[i - 1], previousValue = values[i - 1]
      if (current.year === null || previous.year !== current.year - 1 || previous.complete !== true || !present(previous.source) || !knownBy(previous.knownAt, opts.asOf) || previousValue === null || previous.currency !== current.currency || previous.basis !== current.basis) { limited = true; break }
      if (previousValue <= 0) break
      const a = Math.round(previousValue * 1e8) / 1e8, b = Math.round(currentValue * 1e8) / 1e8
      if (growth ? b <= a : b < a) break
      count++
    }
    const out = metric(limited && count === 0 ? null : count, "count", definition, "incomplete_coverage")
    return { ...out, status: limited && out.value !== null ? "partial" as const : out.status,
      reason: limited ? "incomplete_coverage" : out.reason, coverage: { observations: eligible.length, limited }, asOf: opts.asOf }
  }
  return { noCut: run(false), increasing: run(true) }
}

export function calculateRoce(f: { ebit?: Fact; openingAssets?: Fact; openingLiabilities?: Fact; closingAssets?: Fact; closingLiabilities?: Fact }, asOf: string): Metric {
  const all = [f.ebit, f.openingAssets, f.openingLiabilities, f.closingAssets, f.closingLiabilities]
  const failure = all.map((v) => factFailure(v, asOf)).find(Boolean)
  if (failure) return metric(null, "percent", "roce_average_capital_employed", failure)
  if (all.some((v) => !["annual", "TTM"].includes(v!.basis)) || new Set(all.map((v) => v!.basis)).size !== 1) return metric(null, "percent", "roce_average_capital_employed", "incompatible_basis")
  if (all.some((v) => !ccy(v!.currency)) || new Set(all.map((v) => v!.currency)).size !== 1) return metric(null, "percent", "roce_average_capital_employed", "incompatible_currency")
  if (!f.openingAssets!.periodEnd || f.openingAssets!.periodEnd !== f.openingLiabilities!.periodEnd || !f.closingAssets!.periodEnd ||
      f.closingAssets!.periodEnd !== f.closingLiabilities!.periodEnd || f.ebit!.periodEnd !== f.closingAssets!.periodEnd ||
      f.openingAssets!.periodEnd >= f.closingAssets!.periodEnd) return metric(null, "percent", "roce_average_capital_employed", "incompatible_period")
  const average = (f.openingAssets!.value! - f.openingLiabilities!.value!) / 2 + (f.closingAssets!.value! - f.closingLiabilities!.value!) / 2
  if (!finite(average)) return metric(null, "percent", "roce_average_capital_employed", "non_finite_value")
  return average > 0 ? metric(100 * f.ebit!.value! / average, "percent", "roce_average_capital_employed") : metric(null, "percent", "roce_average_capital_employed", "nonpositive_denominator")
}

export const QUALITY_WEIGHTS = Object.freeze({ fcfPayout: .30, dpsCagr: .20, roce: .20, leverage: .15, noCut: .15 } as const)
type QualityKey = keyof typeof QUALITY_WEIGHTS
export function qualityComponent(key: QualityKey, value: number | null): number | null {
  if (!finite(value)) return null
  if (key === "fcfPayout") return value < 0 ? null : value <= 60 ? 100 : value <= 80 ? 70 : value <= 100 ? 40 : 0
  if (key === "dpsCagr") return value >= 8 ? 100 : value >= 4 ? 70 : value >= 0 ? 40 : 0
  if (key === "roce") return value >= 15 ? 100 : value >= 10 ? 70 : value >= 5 ? 40 : 0
  if (key === "leverage") return value <= 1 ? 100 : value <= 2 ? 70 : value <= 3 ? 40 : 0
  return value < 0 || !Number.isInteger(value) ? null : value >= 10 ? 100 : value >= 5 ? 70 : value >= 1 ? 40 : 0
}
export function classifyQualityEvidence(value: number | null) {
  return !finite(value) || value < 0 || value > 100 ? null : value >= 80 ? "strong_evidence" : value >= 60 ? "mixed_evidence" : "weak_evidence"
}
export function calculateQualityBreakdown(inputs: Record<QualityKey, number | null>, eligible = true) {
  const components = (Object.keys(QUALITY_WEIGHTS) as QualityKey[]).map((key) => {
    const score = eligible ? qualityComponent(key, inputs[key]) : null, weight = QUALITY_WEIGHTS[key]
    return { key, input: inputs[key], score, weight, weightedScore: score === null ? null : weight * score }
  })
  const complete = components.every((c) => c.score !== null)
  const value = eligible && complete ? components.reduce((sum, c) => sum + c.weightedScore!, 0) : null
  return { value, classification: classifyQualityEvidence(value),
    components, coverageWeight: components.filter((c) => c.score !== null).reduce((sum, c) => sum + c.weight, 0),
    reason: !eligible ? "not_applicable" : !complete ? "incomplete_coverage" : null, methodologyVersion: DIVIDEND_METHODOLOGY }
}
export function linearQuantile(values: number[], percentile: number): number | null {
  if (!values.length || values.some((v) => !finite(v)) || !finite(percentile) || percentile < 0 || percentile > 1) return null
  const sorted = [...values].sort((a, b) => a - b), h = (sorted.length - 1) * percentile
  const fraction = h - Math.floor(h)
  const value = (1 - fraction) * sorted[Math.floor(h)] + fraction * sorted[Math.ceil(h)]
  return finite(value) ? value : null
}
export interface YieldSample { date: string; yieldPercent: number | null; currency: string | null; complete: boolean; basis: "point_in_time" | "reconstructed" }
export function calculateWeissStyleSignal(history: YieldSample[], currentYield: number | null, opts: { asOf: string; currency: string | null; range?: YearRange }) {
  const unavailable = (reason: string, observations: number) => ({ signal: null, lower: null, median: null, upper: null, observations, fromDate: null, toDate: null, reason, methodologyVersion: DIVIDEND_METHODOLOGY })
  evaluationTime(opts.asOf)
  if (history.some((s) => !isoDate(s.date))) return unavailable("incompatible_period", 0)
  if (![5, 10, 15, 20, "all"].includes(opts.range ?? 5)) return unavailable("invalid_range", 0)
  const sorted = history.filter((s) => s.date <= isoDate(opts.asOf)!).sort((a, b) => b.date.localeCompare(a.date))
  if (!ccy(opts.currency) || !finite(currentYield) || currentYield < 0) return unavailable("missing_current_yield", 0)
  if (new Set(sorted.map((s) => s.date)).size !== sorted.length) return unavailable("incompatible_period", 0)
  const values: number[] = []
  const dates: string[] = []
  let lastMonth: number | null = null
  const cap = opts.range === "all" ? Infinity : (opts.range ?? 5) * 12
  for (const sample of sorted) {
    const d = new Date(`${sample.date}T00:00:00Z`), month = d.getUTCFullYear() * 12 + d.getUTCMonth()
    const monthEnd = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10)
    if (!isoDate(sample.date) || sample.date !== monthEnd || sample.complete !== true || sample.basis !== "point_in_time" || sample.currency !== opts.currency || !finite(sample.yieldPercent) || sample.yieldPercent < 0 || (lastMonth !== null && month !== lastMonth - 1)) break
    values.push(sample.yieldPercent); dates.push(sample.date); lastMonth = month
    if (values.length === cap) break
  }
  if (values.length < 60) return unavailable("incomplete_coverage", values.length)
  const lower = linearQuantile(values, .25)!, median = linearQuantile(values, .5)!, upper = linearQuantile(values, .75)!
  return { signal: currentYield > upper ? "higher_yield_band" : currentYield < lower ? "lower_yield_band" : "within_band",
    lower, median, upper, observations: values.length, fromDate: dates.at(-1)!, toDate: dates[0], reason: null, methodologyVersion: DIVIDEND_METHODOLOGY }
}

export interface DividendMetricsInput {
  asOf: string
  price?: Fact
  paidTtmDps?: Fact
  annualDps: AnnualObservation[]
  annualRevenue: AnnualObservation[]
  annualEps: AnnualObservation[]
  splits: SplitObservation[]
  splitsComplete: boolean
  financial: { cashDividends?: Fact; paidPeriodDps?: Fact; fcf?: Fact; eps?: Fact; fcfPerShare?: Fact; salesPerShare?: Fact;
    ebit?: Fact; openingAssets?: Fact; openingLiabilities?: Fact; closingAssets?: Fact; closingLiabilities?: Fact;
    interestDebt?: Fact; cash?: Fact; ebitda?: Fact }
  forward?: { confirmedAnnual: boolean; dps?: Fact; eps?: Fact; fcfPerShare?: Fact }
  yieldHistory: YieldSample[]
  /** true: evidenced non-financial common-equity model; null: unknown applicability. */
  commonEquity: boolean | null
}
/** Only calculation evidence is returned; authored review safety/fair value are not inputs. */
export function calculateDividendMetrics(input: DividendMetricsInput) {
  const price = input.price?.basis === "market" ? input.price : undefined
  const historical = (fact: Fact | undefined) => fact && ["annual", "TTM"].includes(fact.basis) ? fact : undefined
  const ratio = (n: Fact | undefined, d: Fact | undefined, definition: string, opts = {}) => calculateComparableRatio(n, d, { asOf: input.asOf, definition, ...opts })
  const dpsCagr = calculateGrowthCoverage(input.annualDps, { ...input, perShare: true, definition: "regular_dps_five_year_cagr" })
  const revenueCagr = calculateGrowthCoverage(input.annualRevenue, { ...input, definition: "revenue_five_year_cagr" })
  const epsCagr = calculateGrowthCoverage(input.annualEps, { ...input, perShare: true, definition: "diluted_eps_five_year_cagr" })
  const streaks = calculateDividendStreaks(input.annualDps, input)
  const ttmDpsFailure = factFailure(input.paidTtmDps, input.asOf) ?? (input.paidTtmDps?.basis !== "paid_regular_TTM" ? "incompatible_basis" : null) ??
    (!ccy(input.paidTtmDps!.currency) || input.paidTtmDps!.shareComparable !== true || !present(input.paidTtmDps!.shareBasis) || input.paidTtmDps!.shareAsOf !== isoDate(input.asOf) ? "unknown_share_basis" : null) ??
    (input.paidTtmDps!.periodEnd !== isoDate(input.asOf) ? "incompatible_period" : null) ??
    (input.paidTtmDps!.value! < 0 ? "invalid_sign" : null)
  const ttmDps = { ...metric(ttmDpsFailure ? null : input.paidTtmDps!.value, "currency_per_share", "paid_regular_TTM_dps", ttmDpsFailure), currency: input.paidTtmDps?.currency ?? null }
  const ttmYield = ttmDpsFailure ? metric(null, "percent", "paid_regular_TTM_yield", ttmDpsFailure) : ratio(input.paidTtmDps, price, "paid_regular_TTM_yield", { percent: true, matchPeriod: false, perShare: true, nonnegativeNumerator: true })
  const forward = input.forward
  const forwardKnown = forward?.confirmedAnnual === true && forward.dps?.basis === "forward_annual"
  const forwardYield = forwardKnown ? ratio(forward.dps, price, "confirmed_forward_yield", { percent: true, matchPeriod: false, perShare: true, nonnegativeNumerator: true }) : metric(null, "percent", "confirmed_forward_yield", "missing_forward_rate")
  const forwardEpsPayout = forwardKnown ? ratio(forward.dps, forward.eps, "forward_EPS_payout", { percent: true, perShare: true, nonnegativeNumerator: true }) : metric(null, "percent", "forward_EPS_payout", "missing_forward_rate")
  const forwardFcfPayout = forwardKnown ? ratio(forward.dps, forward.fcfPerShare, "forward_FCF_payout", { percent: true, perShare: true, nonnegativeNumerator: true }) : metric(null, "percent", "forward_FCF_payout", "missing_forward_rate")
  const f = input.financial
  const fcfPayout = ratio(historical(f.cashDividends), historical(f.fcf), "cash_dividends_generic_FCF_payout", { percent: true, nonnegativeNumerator: true })
  const epsPayout = ratio(historical(f.paidPeriodDps), historical(f.eps), "paid_period_total_DPS_EPS_payout", { percent: true, perShare: true, nonnegativeNumerator: true })
  const roce = calculateRoce(f, input.asOf)
  const debtFailure = factFailure(f.interestDebt, input.asOf) ?? factFailure(f.cash, input.asOf)
  const compatibleDebt = !debtFailure && f.interestDebt!.periodEnd === f.cash!.periodEnd && f.interestDebt!.currency === f.cash!.currency
  const netDebt = compatibleDebt ? { ...f.interestDebt!, value: f.interestDebt!.value! - f.cash!.value! } : undefined
  const leverage = ratio(netDebt, f.ebitda, "net_debt_EBITDA")
  const pe = ratio(price, historical(f.eps), "price_diluted_EPS", { matchPeriod: false, perShare: true })
  const forwardPe = ratio(price, forward?.eps?.basis === "forward_annual" ? forward.eps : undefined, "price_forward_diluted_EPS", { matchPeriod: false, perShare: true })
  const priceFcf = ratio(price, historical(f.fcfPerShare), "price_generic_FCF_per_share", { matchPeriod: false, perShare: true })
  const priceSales = ratio(price, historical(f.salesPerShare), "price_sales_per_share", { matchPeriod: false, perShare: true })
  const chowder = metric(ttmYield.value !== null && dpsCagr.value !== null ? ttmYield.value + dpsCagr.value : null, "percentage_points", "chowder_percentage_points", "incomplete_coverage")
  const computedQuality = calculateQualityBreakdown({ fcfPayout: fcfPayout.value, dpsCagr: dpsCagr.value, roce: roce.value, leverage: leverage.value,
    noCut: streaks.noCut.status === "available" ? streaks.noCut.value : null }, input.commonEquity === true && ttmDps.value !== null && ttmDps.value > 0)
  const quality = input.commonEquity !== false && (input.commonEquity === null || ttmDps.value === null) ? { ...computedQuality, value: null, classification: null,
    reason: input.commonEquity === null ? "unknown_applicability" : "incomplete_coverage" } : computedQuality
  return { methodologyVersion: DIVIDEND_METHODOLOGY, ttmDps, ttmYield, forwardYield, forwardEpsPayout, forwardFcfPayout,
    dpsCagr, revenueCagr, epsCagr, streaks, fcfPayout, epsPayout, roce, leverage, pe, forwardPe, priceFcf, priceSales, chowder, quality,
    yieldSignal: calculateWeissStyleSignal(input.yieldHistory, ttmYield.value, { asOf: input.asOf, currency: input.price?.currency ?? null }) }
}

/** Calendar periods have explicit years; fiscal periods need supplied fiscal metadata. */
export function annualRegularDps(rows: DividendPeriodResult[], fiscalYears: Record<string, number> = {}, knownAt: string | null = null): AnnualObservation[] {
  return rows.map((r) => ({ year: r.period.basis === "calendar_payment" ? Number(r.period.start.slice(0, 4)) : fiscalYears[r.period.key] ?? null,
    periodEnd: r.period.end, value: r.paid.regular, currency: r.period.currency, basis: r.period.basis,
    complete: r.complete, ytd: r.ytd || r.future, source: "canonical_paid_regular_dataset", knownAt, shareAsOf: r.shareAsOf, shareComparable: r.shareComparable }))
}
