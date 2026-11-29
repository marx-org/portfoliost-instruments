/** Canonical research datasets (#64), independent from legacy response adapters. */
import { eq } from "drizzle-orm"
import type { DB } from "../db/index.js"
import { dividends } from "../db/schema.js"
import { fetchDividendHistory, fetchFundamentals } from "../adapters/cachest.js"
import { providerSymbol } from "../adapters/symbol.js"
import { loadStatementsThrough, type StoredRow } from "./fundamentals.js"
import { loadDividendsThrough } from "./dividends-store.js"
import { getPriceBarSeries } from "./price-bars.js"

export type YearRange = 5 | 10 | 15 | 20 | "all"
type Status = "available" | "partial" | "unavailable"
export interface UnitBasis {
  currency: string | null
  moneyScale: number
  perShareScale: number
  shareScale: number
  source: string
}
export interface DatasetPoint {
  value: number | null
  currency: string | null
  status: Status
  reason: string | null
  periodEnd: string | null
  fiscalYear: number | null
  fiscalPeriod: string | null
  periodLabel: "fiscal_year" | "year_ended" | null
  nativeCurrency: string | null
  provider: string | null
  sourceField: string | null
  publishedAt: string | null
  fetchedAt: string | null
  basis: string
}
export interface FinancialDataset {
  id: string
  years: number[]
  coveredYears: number[]
  missingYears: number[]
  series: { key: string; unit: "money" | "percent" | "count"; points: DatasetPoint[] }[]
  status: Status
}
type Statements = { income: StoredRow[]; balance: StoredRow[]; cash: StoredRow[] }
type Row = Record<string, unknown>

const number = (v: unknown): number | null => {
  if (typeof v !== "number" && !(typeof v === "string" && v.trim())) return null
  const n = Number(v); return Number.isFinite(n) ? n : null
}
const string = (v: unknown): string | null => typeof v === "string" && v.trim() ? v.trim() : null
const currencyCode = (v: unknown): string | null => typeof v === "string" && /^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : null
export function isoDate(v: unknown): string | null {
  const s = string(v)?.slice(0, 10)
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null
  const date = new Date(`${s}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === s ? s : null
}
function field(row: Row, keys: string[]) {
  for (const key of keys) { const value = number(row[key]); if (value !== null) return { value, key } }
  return { value: null, key: null }
}

/** Range slots retain missing years; coveredYears never claims they were observed. */
export function selectCoveredYears(years: number[], range: YearRange) {
  if (range !== "all" && ![5, 10, 15, 20].includes(range)) throw new Error("Invalid research year range")
  const observed = [...new Set(years)].sort((a, b) => a - b)
  if (!observed.length) return { years: [], coveredYears: [], missingYears: [] }
  const end = observed.at(-1)!, start = range === "all" ? observed[0] : end - range + 1
  const slots = Array.from({ length: end - start + 1 }, (_, i) => start + i)
  return { years: slots, coveredYears: slots.filter((y) => observed.includes(y)), missingYears: slots.filter((y) => !observed.includes(y)) }
}
function yearOf(r: StoredRow): number | null {
  const y = r.fiscalYear ?? (r.periodEnd ? Number(r.periodEnd.slice(0, 4)) : null)
  return y !== null && Number.isInteger(y) && y > 0 && y <= 9999 ? y : null
}
function rowsByYear(rows: StoredRow[], asOf: string) {
  const result = new Map<number, StoredRow[]>()
  for (const row of rows) {
    const y = yearOf(row)
    if (y === null || !isoDate(row.periodEnd) || row.periodEnd! > asOf || (row.fiscalPeriod !== null && row.fiscalPeriod !== "FY")) continue
    const published = isoDate(row.payload.accepted_date ?? row.payload.filing_date)
    if (published && published > asOf) continue
    result.set(y, [...(result.get(y) ?? []), row])
  }
  return result
}
function samePeriod(a: StoredRow, b: StoredRow) {
  return Boolean(a.periodEnd && a.periodEnd === b.periodEnd && (
    (a.provider && a.provider === b.provider) ||
    (a.fiscalYear !== null && a.fiscalYear === b.fiscalYear && a.fiscalPeriod === "FY" && b.fiscalPeriod === "FY")
  ))
}
function missing(reason: string, basis = "source-defined"): DatasetPoint {
  return { value: null, currency: null, status: "unavailable", reason, periodEnd: null,
    fiscalYear: null, fiscalPeriod: null, periodLabel: null, nativeCurrency: null,
    provider: null, sourceField: null, publishedAt: null, fetchedAt: null, basis }
}
function units(row: StoredRow, explicit?: UnitBasis): UnitBasis | null {
  if (explicit) return string(explicit.source) ? { ...explicit, currency: currencyCode(explicit.currency) } : null
  // Audited fmp/yfinance statement numbers are base units. Trading currency is
  // NOT statement currency: only reported_currency/currency can declare it.
  if (!["fmp", "yfinance"].includes(row.provider ?? "")) return null
  return { currency: currencyCode(row.payload.reported_currency ?? row.payload.currency),
    moneyScale: 1, perShareScale: 1, shareScale: 1, source: row.provider! }
}
function point(row: StoredRow | undefined, keys: string[], kind: "money" | "count" | "perShare", basis: string, explicit?: UnitBasis, outflow = false): DatasetPoint {
  if (!row) return missing("missing_period", basis)
  const u = units(row, explicit), raw = field(row.payload, keys)
  if (raw.value === null) return { ...missing("missing_line_item", basis), periodEnd: row.periodEnd, provider: row.provider }
  if (!u) return { ...missing("unknown_unit", basis), periodEnd: row.periodEnd, provider: row.provider }
  const scale = kind === "count" ? u.shareScale : kind === "perShare" ? u.perShareScale : u.moneyScale
  if (!Number.isFinite(scale) || scale <= 0) return missing("unknown_unit", basis)
  if (outflow && raw.value > 0) return { ...missing("invalid_outflow_sign", basis), periodEnd: row.periodEnd, sourceField: raw.key, provider: row.provider }
  const value = raw.value * scale * (outflow ? -1 : 1)
  if (!Number.isFinite(value)) return missing("non_finite_value", basis)
  if (kind === "count" && value < 0) return missing("invalid_count", basis)
  const ccy = kind === "count" ? null : u.currency
  return { value, currency: ccy, status: kind !== "count" && !ccy ? "partial" : "available",
    reason: kind !== "count" && !ccy ? "unknown_currency" : null,
    periodEnd: row.periodEnd, fiscalYear: row.fiscalYear, fiscalPeriod: row.fiscalPeriod,
    periodLabel: row.fiscalYear === null ? "year_ended" : "fiscal_year", nativeCurrency: u.currency,
    provider: row.provider, sourceField: raw.key,
    publishedAt: string(row.payload.accepted_date ?? row.payload.filing_date), fetchedAt: row.fetchedAt.toISOString(), basis }
}
function fcf(row: StoredRow | undefined, u?: UnitBasis): DatasetPoint {
  const reported = point(row, ["free_cash_flow"], "money", "generic provider FCF; not FCFE", u)
  if (reported.value !== null || !row) return reported
  const cfo = point(row, ["operating_cash_flow", "net_cash_from_operating_activities"], "money", "CFO", u)
  const capex = point(row, ["capital_expenditure", "purchase_of_property_plant_and_equipment"], "money", "capex expenditure", u, true)
  if (cfo.value === null || capex.value === null) return missing("missing_line_item", "generic CFO minus capex; not FCFE")
  const value = cfo.value - capex.value
  return Number.isFinite(value) ? { ...cfo, value, sourceField: `${cfo.sourceField}-${capex.sourceField}`, basis: "generic CFO minus capex; not FCFE" } : missing("non_finite_value")
}
const dividendKeys = ["cash_dividends_paid", "net_dividends_paid", "common_dividends_paid", "common_stock_dividend_paid"]

export function buildFinancialTrendDatasets(input: Statements, opts: { asOf: string; range?: YearRange; units?: Partial<Record<keyof Statements, UnitBasis>> }): FinancialDataset[] {
  if (isoDate(opts.asOf) !== opts.asOf) throw new Error("Research asOf must be a UTC calendar date")
  const maps = { income: rowsByYear(input.income, opts.asOf), balance: rowsByYear(input.balance, opts.asOf), cash: rowsByYear(input.cash, opts.asOf) }
  const get = (kind: keyof Statements, year: number) => { const rows = maps[kind].get(year); return rows?.length === 1 ? rows[0] : undefined }
  const make = (id: string, kinds: (keyof Statements)[], definitions: { key: string; unit: "money" | "percent" | "count"; read: (year: number) => DatasetPoint }[]): FinancialDataset => {
    const coverage = selectCoveredYears(kinds.flatMap((k) => [...maps[k].keys()]), opts.range ?? 5)
    const series = definitions.map((d) => ({ key: d.key, unit: d.unit, points: coverage.years.map(d.read) }))
    const points = series.flatMap((s) => s.points)
    return { id, ...coverage, series, status: !points.some((p) => p.value !== null) ? "unavailable" : points.some((p) => p.status !== "available") ? "partial" : "available" }
  }
  const incPoint = (year: number, keys: string[], kind: "money" | "perShare", basis: string) => point(get("income", year), keys, kind, basis, opts.units?.income)
  const cashFcf = (year: number) => fcf(get("cash", year), opts.units?.cash)
  const cashDiv = (year: number) => point(get("cash", year), dividendKeys, "money", "source cash dividends expenditure, includes disclosed specials", opts.units?.cash, true)
  return [
    make("revenue", ["income"], [{ key: "revenue", unit: "money", read: (y) => incPoint(y, ["total_revenue", "operating_revenue", "revenue"], "money", "annual revenue") }]),
    make("fcf-payout", ["cash"], [{ key: "fcfPayout", unit: "percent", read: (y) => {
      const a = cashDiv(y), b = cashFcf(y)
      if (a.value === null || b.value === null) return missing("missing_line_item", "cash dividends / generic FCF")
      if (!a.currency || a.currency !== b.currency) return missing("unknown_currency", "cash dividends / generic FCF")
      if (b.value <= 0) return missing("nonpositive_denominator", "cash dividends / generic FCF")
      const value = 100 * a.value / b.value
      return Number.isFinite(value) ? { ...b, value, currency: null, status: "available", reason: null, basis: "cash dividends / generic FCF (%)" } : missing("non_finite_value")
    } }]),
    make("eps-fcf", ["income", "cash"], [
      { key: "eps", unit: "money", read: (y) => incPoint(y, ["diluted_earnings_per_share"], "perShare", "diluted EPS") },
      { key: "fcfPerShare", unit: "money", read: (y) => {
        const cash = get("cash", y), income = get("income", y)
        if (!cash || !income || !samePeriod(cash, income)) return missing("incompatible_period", "generic FCF / diluted weighted-average shares")
        const numerator = cashFcf(y), shares = point(income, ["weighted_average_diluted_shares_outstanding"], "count", "diluted weighted-average shares", opts.units?.income)
        if (numerator.value === null || shares.value === null) return missing("missing_line_item")
        if (shares.value <= 0) return missing("nonpositive_denominator")
        const value = numerator.value / shares.value
        return Number.isFinite(value) ? { ...numerator, value, basis: "generic FCF / matched diluted weighted-average shares; not FCFE" } : missing("non_finite_value")
      } },
    ]),
    make("cash-allocation", ["cash"], [
      { key: "freeCashFlow", unit: "money", read: cashFcf },
      { key: "dividendsPaid", unit: "money", read: cashDiv },
      { key: "buybacks", unit: "money", read: (y) => point(get("cash", y), ["repurchase_of_common_equity", "repurchase_of_capital_stock"], "money", "gross repurchases expenditure, not net issuance", opts.units?.cash, true) },
    ]),
    make("shares", ["balance"], [{ key: "sharesOutstanding", unit: "count", read: (y) => point(get("balance", y), ["ordinary_shares_number"], "count", "period-end ordinary shares, not weighted-average shares", opts.units?.balance) }]),
    make("balance-sheet", ["balance"], [
      { key: "equity", unit: "money", read: (y) => point(get("balance", y), ["total_common_equity", "common_stock_equity"], "money", "common equity, excludes non-controlling interests", opts.units?.balance) },
      { key: "cash", unit: "money", read: (y) => point(get("balance", y), ["cash_and_cash_equivalents"], "money", "period-end cash and equivalents", opts.units?.balance) },
      { key: "longTermDebt", unit: "money", read: (y) => point(get("balance", y), ["long_term_debt"], "money", "long-term debt, not total debt", opts.units?.balance) },
    ]),
  ]
}

export type DividendType = "regular" | "special" | "unknown"
export type DividendStatus = "paid" | "declared" | "predicted" | "unknown"
export interface DividendObservation {
  exDate: string
  paymentDate: string | null
  declarationDate: string | null
  amount: number | null
  currency: string | null
  type: DividendType
  status: DividendStatus
  knownAt: string | null
  adjustment: "raw" | "split_adjusted" | "unknown"
  adjustmentAsOf: string | null
  provider: string | null
  fetchedAt: string
}
function explicitStatus(v: unknown): DividendStatus {
  const s = string(v)?.toLowerCase()
  if (s && /^(paid|wyplacona|wypłacona)$/.test(s)) return "paid"
  if (s && /^(declared|confirmed|uchwalona|uchwalona dywidenda)$/.test(s)) return "declared"
  if (s && /^(forecast|predicted|rekomendowana)$/.test(s)) return "predicted"
  return "unknown"
}
/** Never promote the legacy ex-date-inferred paid status into payment evidence. */
export function dividendObservation(row: typeof dividends.$inferSelect): DividendObservation {
  const raw = row.payload && typeof row.payload === "object" && !Array.isArray(row.payload) ? row.payload as Row : {}
  const type = string(raw.type ?? raw.dividend_type)?.toLowerCase()
  const adjustment = string(raw.adjustment)
  return { exDate: row.exDate, paymentDate: isoDate(row.paymentDate), declarationDate: isoDate(row.declarationDate),
    amount: number(row.amount), currency: currencyCode(row.currency),
    type: type === "regular" || type === "special" ? type : "unknown", status: explicitStatus(raw.status),
    knownAt: string(raw.published_at), adjustment: adjustment === "raw" || adjustment === "split_adjusted" ? adjustment : "unknown",
    adjustmentAsOf: isoDate(raw.adjustment_as_of), provider: row.provider, fetchedAt: row.fetchedAt.toISOString() }
}
export interface CoverageWindow { start: string; end: string; currency: string; paidComplete: boolean; typeComplete: boolean; source: string }
export interface DividendPeriod { key: string; start: string; end: string; currency: string | null; basis: "fiscal_payment" | "calendar_payment" }
export interface DividendPeriodResult {
  period: DividendPeriod
  ytd: boolean
  future: boolean
  complete: boolean
  shareComparable: boolean
  shareAsOf: string | null
  paid: Record<DividendType, number | null>
  declared: Record<DividendType, number | null>
  predicted: Record<DividendType, number | null>
  unknownStatusCount: number
  unknownPaymentDateCount: number
  status: Status
}
function coverageFor(windows: CoverageWindow[], start: string, end: string, currency: string | null) {
  return windows.some((w) => isoDate(w.start) === w.start && isoDate(w.end) === w.end && w.start <= w.end &&
    w.start <= start && w.end >= end && w.currency === currency && w.paidComplete === true && w.typeComplete === true && string(w.source))
}
function dividendAmountAt(event: DividendObservation, date: string, splits: SplitObservation[], complete: boolean): number | null {
  if (!complete || event.amount === null || !Number.isFinite(event.amount) || event.amount < 0 || !event.paymentDate || event.adjustment === "unknown") return null
  if (event.adjustment === "split_adjusted" && (!event.adjustmentAsOf || event.adjustmentAsOf < event.paymentDate || event.adjustmentAsOf > date)) return null
  if (splits.some((s) => !isoDate(s.date) || !Number.isFinite(s.newSharesPerOldShare) || s.newSharesPerOldShare <= 0)) return null
  const from = event.adjustment === "split_adjusted" ? event.adjustmentAsOf! : event.paymentDate
  const factor = splits.filter((s) => s.date > from && s.date <= date).reduce((f, s) => f * s.newSharesPerOldShare, 1)
  const value = event.amount / factor
  return Number.isFinite(value) ? value : null
}
export function buildDividendYearSeries(rows: DividendObservation[], opts: { asOf: string; periods?: DividendPeriod[]; coverage?: CoverageWindow[]; splits?: SplitObservation[]; splitsComplete?: boolean }): DividendPeriodResult[] {
  if (isoDate(opts.asOf) !== opts.asOf) throw new Error("Research asOf must be a UTC calendar date")
  const years = [...new Set(rows.map((r) => r.paymentDate?.slice(0, 4)).filter((y): y is string => Boolean(y)))].sort()
  const periods = opts.periods ?? years.map((y) => {
    const currencies = [...new Set(rows.filter((r) => r.paymentDate?.startsWith(y)).map((r) => r.currency).filter(Boolean))]
    return { key: y, start: `${y}-01-01`, end: `${y}-12-31`, currency: currencies.length === 1 ? currencies[0] : null, basis: "calendar_payment" as const }
  })
  return periods.map((period) => {
    const future = period.start > opts.asOf
    const ytd = !future && period.end > opts.asOf
    const evidence = rows.filter((r) => r.paymentDate && r.paymentDate >= period.start && r.paymentDate <= period.end)
    const paidRows = evidence.filter((r) => r.status === "paid" && r.paymentDate! <= opts.asOf)
    const comparisonDate = ytd ? opts.asOf : period.end
    const shareComparable = !future && opts.splitsComplete === true && paidRows.every((r) => dividendAmountAt(r, comparisonDate, opts.splits ?? [], true) !== null)
    const complete = shareComparable && !ytd && !future && Boolean(period.currency) && coverageFor(opts.coverage ?? [], period.start, period.end, period.currency) &&
      !paidRows.some((r) => r.type === "unknown" || r.amount === null || r.amount < 0 || r.currency !== period.currency) &&
      !evidence.some((r) => r.status === "unknown") && !rows.some((r) => (r.status === "paid" || r.status === "unknown") && !r.paymentDate)
    const total = (status: "paid" | "declared" | "predicted", type: DividendType) => {
      const events = evidence.filter((r) => r.status === status && r.type === type && (status !== "paid" || r.paymentDate! <= opts.asOf))
      if (!events.length) return status === "paid" && complete && type !== "unknown" ? 0 : null
      if (!period.currency || events.some((r) => r.amount === null || r.amount < 0 || r.currency !== period.currency)) return null
      const amounts = events.map((r) => status === "paid" ? dividendAmountAt(r, comparisonDate, opts.splits ?? [], opts.splitsComplete === true) : r.amount)
      if (amounts.some((a) => a === null)) return null
      const value = amounts.reduce<number>((sum, a) => sum + a!, 0)
      return Number.isFinite(value) ? value : null
    }
    const totals = (s: "paid" | "declared" | "predicted") => ({ regular: total(s, "regular"), special: total(s, "special"), unknown: total(s, "unknown") })
    return { period, ytd, future, complete, shareComparable, shareAsOf: shareComparable ? comparisonDate : null,
      paid: totals("paid"), declared: totals("declared"), predicted: totals("predicted"),
      unknownStatusCount: evidence.filter((r) => r.status === "unknown").length,
      unknownPaymentDateCount: rows.filter((r) => !r.paymentDate).length,
      status: complete ? "available" : evidence.length ? "partial" : "unavailable" }
  })
}

export interface PriceObservation {
  date: string; close: number; currency: string | null; knownAt: string | null
  adjustment: "raw" | "split_adjusted" | "total_return" | "unknown"; adjustmentAsOf: string | null
}
export interface SplitObservation { date: string; newSharesPerOldShare: number }
function anniversary(date: string) {
  const d = new Date(`${date}T00:00:00Z`), year = d.getUTCFullYear() - 1, month = d.getUTCMonth()
  const day = Math.min(d.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate())
  return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10)
}
function availableBy(value: string | null, date: string) {
  if (!value || !isoDate(value) || (!/^\d{4}-\d{2}-\d{2}$/.test(value) && !/(Z|[+-]\d{2}:\d{2})$/.test(value))) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && time <= Date.parse(`${date}T23:59:59.999Z`)
}
export function buildHistoricalYieldSeries(rows: DividendObservation[], prices: PriceObservation[], dates: string[], opts: { coverage: CoverageWindow[]; splits: SplitObservation[]; splitsComplete: boolean; asOf: string }) {
  return dates.map((date) => {
    const failure = (reason: string) => ({ date, dps: null, price: null, yieldPercent: null, reason, status: "unavailable" as const })
    if (!isoDate(date) || date > opts.asOf) return failure("invalid_comparison_date")
    const price = prices.filter((p) => p.date <= date).sort((a, b) => b.date.localeCompare(a.date))[0]
    if (!price || !isoDate(price.date) || !Number.isFinite(price.close) || price.close <= 0 || (Date.parse(date) - Date.parse(price.date)) / 86400000 > 7) return failure("missing_price")
    if (!price.currency || !coverageFor(opts.coverage, anniversary(date), date, price.currency)) return failure("incomplete_coverage")
    if (!opts.splitsComplete || price.adjustment === "unknown" || price.adjustment === "total_return" ||
        (price.adjustment === "split_adjusted" && price.adjustmentAsOf !== date)) return failure("unknown_adjustment")
    if (opts.splits.some((s) => !isoDate(s.date) || !Number.isFinite(s.newSharesPerOldShare) || s.newSharesPerOldShare <= 0)) return failure("unknown_adjustment")
    if (!availableBy(price.knownAt, date)) return failure("missing_publication_time")
    if (rows.some((r) => (r.status === "paid" || r.status === "unknown") && !r.paymentDate)) return failure("unknown_payment_date")
    if (rows.some((r) => r.status === "unknown" && r.paymentDate && r.paymentDate > anniversary(date) && r.paymentDate <= date)) return failure("unknown_status")
    const events = rows.filter((r) => r.status === "paid" && r.paymentDate! > anniversary(date) && r.paymentDate! <= date)
    let dps = 0
    const priceFactor = price.adjustment === "raw" ? opts.splits.filter((s) => s.date > price.date && s.date <= date).reduce((factor, s) => factor * s.newSharesPerOldShare, 1) : 1
    const comparablePrice = price.close / priceFactor
    if (!Number.isFinite(comparablePrice) || comparablePrice <= 0) return failure("unknown_adjustment")
    for (const event of events) {
      if (event.type === "unknown") return failure("unknown_type")
      if (!availableBy(event.knownAt, date)) return failure("missing_publication_time")
      if (event.type !== "regular") continue
      if (event.amount === null || !Number.isFinite(event.amount) || event.amount < 0 || event.currency !== price.currency) return failure("missing_currency_or_amount")
      const amount = dividendAmountAt(event, date, opts.splits, opts.splitsComplete)
      if (amount === null) return failure("unknown_adjustment")
      dps += amount
    }
    const yieldPercent = 100 * dps / comparablePrice
    return Number.isFinite(dps) && Number.isFinite(yieldPercent) ? { date, dps, price: comparablePrice, yieldPercent, reason: null, status: "available" as const } : failure("non_finite_value")
  })
}

/** Reuse persisted read-through stores; no direct provider access or shadow DB. */
export async function loadResearchDatasetInputs(db: DB, routeSymbol: string, opts: { now?: Date; priceWindow?: { from: string; to: string } } = {}) {
  const now = opts.now ?? new Date(), symbol = providerSymbol(routeSymbol.toUpperCase())
  const [income, balance, cash] = await Promise.all((["income", "balance", "cash"] as const).map((statement) =>
    loadStatementsThrough(db, symbol, { statement, period: "annual" }, () => fetchFundamentals(symbol, statement, "annual"), now)))
  await loadDividendsThrough(db, symbol, () => fetchDividendHistory(symbol), null, now)
  const stored = await db.select().from(dividends).where(eq(dividends.symbol, symbol)) as typeof dividends.$inferSelect[]
  const prices = opts.priceWindow ? await getPriceBarSeries(db, symbol, opts.priceWindow.from, opts.priceWindow.to, now) : null
  return { symbol, statements: { income, balance, cash }, dividends: stored.map(dividendObservation), prices }
}
