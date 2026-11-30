/**
 * §294/§67 — original workbench scenario state and exit-price / discounted-
 * earnings models. Pure and read-only: no provider/DB/ledger writes and no
 * local duplicate of the cash-flow DCF/DDM engine (that stays in #66).
 */
import { z } from "zod"
import { DIVIDEND_METHODOLOGY } from "./dividend-research-methodology.js"
import {
  ValuationInputError,
  annualDiscountSchema,
  annualGrowthSchema,
  calculateDcf,
  calculateDdm,
  calculateValueComparison,
  discountAnnualFlows,
  exitMultipleSchema,
  expandAnnualAssumptions,
  type DiscountedYear,
  type MarketComparisonInput,
} from "./dividend-valuation.js"

export type ScenarioKey = "optimistic" | "base" | "pessimistic"
export type YearSource = "actual" | "analyst" | "model" | "user-override"
export type WorkbenchMethod = "dcf" | "ddm" | "earnings" | "pe" | "ps"
export type WorkbenchBasis = "TTM" | "forward" | "revenue"

const text = z.string().min(1).max(256).refine((s) => s.trim().length > 0)
const finite = z.number().refine(Number.isFinite)
const positive = finite.positive().max(1e19)
const nullableFinite = finite.nullable().default(null)
const nullableText = text.nullable().default(null)
const sourceUrl = z.string().max(2048).refine((s) => s.trim().length > 0).nullable().default(null)
const yearSource = z.enum(["actual", "analyst", "model", "user-override"])
const growth = z.union([annualGrowthSchema, z.array(annualGrowthSchema).min(1).max(30)])
const discount = z.union([annualDiscountSchema, z.array(annualDiscountSchema).min(1).max(30)])
const source = z.strictObject({
  kind: z.enum(["provider", "user"]),
  label: text,
  url: sourceUrl,
  asOf: z.iso.datetime(),
  coverageComplete: z.boolean(),
})

/** One fiscal forecast row. Actual rows are read-only history. */
export const forecastYearSchema = z.strictObject({
  year: z.number().int(),
  source: yearSource,
  revenue: nullableFinite,
  netIncome: nullableFinite,
  eps: nullableFinite,
  margin: nullableFinite,
  salesPerShare: nullableFinite,
  dilutedShares: finite.positive().nullable().default(null),
  sourceLabel: nullableText,
  sourceUrl,
  asOf: z.iso.datetime().nullable().default(null),
  periodEnd: z.iso.date().nullable().default(null),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable().default(null),
  shareBasis: nullableText,
  shareAsOf: z.iso.date().nullable().default(null),
})
export type ForecastYear = z.infer<typeof forecastYearSchema>

export const multiplePresetSchema = z.strictObject({
  source: z.enum(["historical", "consensus", "custom"]),
  label: nullableText,
  min: exitMultipleSchema.nullable().default(null),
  max: exitMultipleSchema.nullable().default(null),
  asOf: z.iso.datetime().nullable().default(null),
}).superRefine((v, ctx) => {
  if ((v.min === null) !== (v.max === null)) ctx.addIssue({ code: "custom", path: ["min"], message: "Both bounds are required" })
  else if (v.min !== null && v.max !== null && v.min > v.max) ctx.addIssue({ code: "custom", path: ["max"], message: "Minimum cannot exceed maximum" })
})
export type MultiplePreset = z.infer<typeof multiplePresetSchema>

const scenarioCommon = z.strictObject({
  listingKey: text,
  scenario: z.enum(["optimistic", "base", "pessimistic"]),
  basis: z.enum(["TTM", "forward", "revenue"]),
  currency: z.string().regex(/^[A-Z]{3}$/),
  shareBasis: text,
  shareAsOf: z.iso.date(),
  horizon: z.number().int().min(1).max(30),
  stageGrowth: growth,
  discountRate: discount,
  terminalMode: z.enum(["multiple", "growth"]),
  terminalMultiple: exitMultipleSchema.nullable().default(null),
  terminalGrowth: finite.gt(-100).max(20).nullable().default(null),
  terminalDiscountRate: annualDiscountSchema.nullable().default(null),
  exitPe: exitMultipleSchema.nullable().default(null),
  exitPs: exitMultipleSchema.nullable().default(null),
  presets: z.array(multiplePresetSchema).max(20).default([]),
  forecast: z.array(forecastYearSchema).max(30).default([]),
  baselineYear: z.number().int().nullable().default(null),
  source,
})
const withModel = <T extends z.ZodRawShape>(shape: T) => scenarioCommon.extend(shape)

/** Internal workbench request; generated HTTP mapping is added by #68. */
export const workbenchRequestSchema = z.discriminatedUnion("method", [
  withModel({ method: z.literal("dcf"), cashFlowBasis: z.literal("FCFE"), perShareBaseline: positive }),
  withModel({ method: z.literal("ddm"), dividendBasis: z.enum(["regular_paid_TTM", "confirmed_forward_annual", "custom_dividend"]), perShareBaseline: positive }),
  withModel({ method: z.literal("earnings"), perShareBaseline: positive }),
  withModel({ method: z.literal("pe"), perShareBaseline: positive }),
  withModel({ method: z.literal("ps"), perShareBaseline: positive }),
]).superRefine((v, ctx) => {
  const error = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message })
  if (Array.isArray(v.stageGrowth) && v.stageGrowth.length !== v.horizon) error("stageGrowth", "Annual vector must match horizon")
  if (Array.isArray(v.discountRate) && v.discountRate.length !== v.horizon) error("discountRate", "Annual vector must match horizon")
  if (v.source.kind === "provider" && !v.source.coverageComplete) error("source", "Provider inputs require evidenced coverage")
  if (v.basis === "revenue" && (v.method === "dcf" || v.method === "ddm")) error("basis", "Cash-flow models require TTM or forward basis")
  if (v.method === "ddm") {
    if (v.terminalMode !== "growth") error("terminalMode", "DDM supports dividend perpetuity only")
    if (v.dividendBasis === "custom_dividend" && v.source.kind !== "user") error("source", "Custom dividend is a user assumption")
    if (v.dividendBasis === "regular_paid_TTM" && v.basis !== "TTM") error("basis", "Paid TTM dividend basis required")
    if (v.dividendBasis === "confirmed_forward_annual" && v.basis !== "forward") error("basis", "Forward annual dividend basis required")
    if (v.terminalMultiple !== null || v.exitPe !== null || v.exitPs !== null) error("terminalMultiple", "DDM does not use an exit multiple")
  }
  if (v.method === "dcf") {
    if (v.exitPe !== null || v.exitPs !== null) error("exitPe", "DCF uses terminalMultiple, not an earnings multiple")
    if (v.terminalMode === "growth") {
      if (v.terminalGrowth === null) error("terminalGrowth", "Terminal growth required")
      if (v.terminalMultiple !== null) error("terminalMultiple", "Unused multiple is not a growth assumption")
      const r = v.terminalDiscountRate ?? (Array.isArray(v.discountRate) ? null : v.discountRate)
      if (r === null) error("terminalDiscountRate", "Variable discount vector needs an explicit terminal rate")
      else if (v.terminalGrowth !== null && r <= v.terminalGrowth) error("terminalGrowth", "Discount rate must exceed terminal growth (r > g)")
    } else {
      if (v.terminalMultiple === null) error("terminalMultiple", "Exit multiple required")
      if (v.terminalGrowth !== null || v.terminalDiscountRate !== null) error("terminalMode", "Multiple mode cannot use perpetuity assumptions")
    }
  } else if (v.method === "ps") {
    if (v.terminalMode !== "multiple") error("terminalMode", "P/S requires an exit multiple")
    if (v.exitPe !== null) error("exitPe", "P/S uses exitPs or terminalMultiple")
    if ((v.exitPs ?? v.terminalMultiple) === null) error("exitPs", "Exit P/S required")
    if (v.exitPs !== null && v.terminalMultiple !== null && v.exitPs !== v.terminalMultiple) error("exitPs", "Conflicting exit multiples")
    if (v.terminalGrowth !== null || v.terminalDiscountRate !== null) error("terminalMode", "P/S cannot use perpetuity assumptions")
  } else if (v.method === "earnings" || v.method === "pe") {
    if (v.terminalMode !== "multiple") error("terminalMode", "Earnings models require an exit multiple")
    if (v.exitPs !== null) error("exitPs", "Earnings models use exitPe or terminalMultiple")
    if ((v.exitPe ?? v.terminalMultiple) === null) error("exitPe", "Exit P/E required")
    if (v.exitPe !== null && v.terminalMultiple !== null && v.exitPe !== v.terminalMultiple) error("exitPe", "Conflicting exit multiples")
    if (v.terminalGrowth !== null || v.terminalDiscountRate !== null) error("terminalMode", "Earnings models cannot use perpetuity assumptions")
  }
  const actual = v.forecast.filter((y) => y.source === "actual")
  if (actual.some((y, i) => i > 0 && y.year <= actual[i - 1].year)) error("forecast", "Actual fiscal years must increase")
  if (new Set(v.forecast.map((y) => y.year)).size !== v.forecast.length) error("forecast", "Forecast years must be unique")
})

export type WorkbenchRequest = z.infer<typeof workbenchRequestSchema>
export interface WorkbenchContext {
  asOf?: string
  market?: MarketComparisonInput | null
  price?: number | null
  priceCurrency?: string | null
  priceAsOf?: string | null
}

function clock(asOf: string) {
  if (!z.iso.datetime().safeParse(asOf).success) throw new ValuationInputError("invalid_clock", "UTC valuation clock required")
  return Date.parse(asOf)
}
function knownBy(value: string | null, asOf: string) {
  if (!value) return false
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59.999Z` : value
  if (!z.iso.datetime().safeParse(normalized).success) return false
  return Date.parse(normalized) <= clock(asOf)
}
function resolveBaselineYear(input: WorkbenchRequest): number {
  if (input.baselineYear !== null) return input.baselineYear
  const actual = input.forecast.filter((y) => y.source === "actual")
  if (actual.length) return Math.max(...actual.map((y) => y.year))
  const projected = input.forecast.filter((y) => y.source !== "actual")
  if (projected.length) return Math.min(...projected.map((y) => y.year)) - 1
  return new Date(clock(input.source.asOf)).getUTCFullYear() - 1
}
function validateForecastRow(row: ForecastYear, baselineYear: number) {
  if (row.source !== "actual" && row.year <= baselineYear) throw new ValuationInputError("actual_read_only", "Only actual rows may describe history")
  if (row.dilutedShares !== null && row.dilutedShares <= 0) throw new ValuationInputError("invalid_shares", "Diluted shares must be positive")
  const close = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b))
  if (row.revenue !== null && row.netIncome !== null && row.margin !== null && row.revenue !== 0 && !close(row.netIncome, row.revenue * row.margin / 100)) {
    throw new ValuationInputError("conflicting_forecast", "Net income, revenue and margin disagree")
  }
  if (row.netIncome !== null && row.eps !== null && row.dilutedShares !== null && !close(row.eps, row.netIncome / row.dilutedShares)) {
    throw new ValuationInputError("conflicting_forecast", "EPS and net income/share count disagree")
  }
  if (row.revenue !== null && row.salesPerShare !== null && row.dilutedShares !== null && !close(row.salesPerShare, row.revenue / row.dilutedShares)) {
    throw new ValuationInputError("conflicting_forecast", "Sales/share and revenue/share count disagree")
  }
}
export function validateWorkbenchRequest(raw: unknown, asOf = new Date().toISOString()): WorkbenchRequest {
  clock(asOf)
  const result = workbenchRequestSchema.safeParse(raw)
  if (!result.success) throw new ValuationInputError("invalid_assumptions", result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "))
  const input = result.data
  if (!knownBy(input.source.asOf, asOf) || input.shareAsOf > asOf.slice(0, 10)) throw new ValuationInputError("future_source", "Source/share basis must be known by the clock")
  const baselineYear = resolveBaselineYear(input)
  for (const row of input.forecast) {
    if (row.asOf && !knownBy(row.asOf, asOf)) throw new ValuationInputError("future_source", "Forecast provenance must be known by the clock")
    validateForecastRow(row, baselineYear)
  }
  return input
}

/** User override → analyst → model; actual rows stay read-only history. */
export function selectForecastYear(state: { years: ForecastYear[] }, year: number): ForecastYear | null {
  return state.years.find((y) => y.year === year) ?? null
}

/** Model one year from explicit prior revenue and user assumptions. */
export function modelForecastYear(priorRevenue: number, growthPercent: number, marginPercent: number, shares: number, year: number): ForecastYear {
  if (![priorRevenue, growthPercent, marginPercent, shares].every(Number.isFinite) || priorRevenue <= 0 || shares <= 0) {
    throw new ValuationInputError("invalid_assumptions", "Revenue, growth, margin and shares must be finite; revenue/shares positive")
  }
  const revenue = priorRevenue * (1 + growthPercent / 100), netIncome = revenue * marginPercent / 100
  const eps = netIncome / shares, salesPerShare = revenue / shares
  if (![revenue, netIncome, eps, salesPerShare].every(Number.isFinite)) throw new ValuationInputError("non_finite_result", "Model year is not finite")
  return { year, source: "model", revenue, netIncome, eps, margin: marginPercent, salesPerShare, dilutedShares: shares,
    sourceLabel: "explicit_user_assumptions", sourceUrl: null, asOf: null, periodEnd: null, currency: null, shareBasis: null, shareAsOf: null }
}

export interface ForecastBaseline {
  year: number
  revenue: number | null
  netIncome: number | null
  eps: number | null
  salesPerShare: number | null
  dilutedShares: number | null
}
export interface ForecastPath {
  mode: "revenue" | "eps"
  revenueGrowth?: number | number[]
  epsGrowth?: number | number[]
  margin?: number | number[]
  dilutedShares?: number | number[]
}
export interface ForecastGridInput {
  listingKey: string
  currency: string
  shareBasis: string
  shareAsOf: string
  asOf?: string
  baseline: ForecastBaseline
  horizon: number
  paths: Record<ScenarioKey, ForecastPath>
  actualYears?: ForecastYear[]
  analystYears?: ForecastYear[]
  overrides?: ForecastYear[]
}
export interface ForecastGrid {
  listingKey: string
  currency: string
  shareBasis: string
  shareAsOf: string
  evaluatedAt: string
  baselineYear: number
  horizon: number
  actual: ForecastYear[]
  scenarios: Record<ScenarioKey, ForecastYear[]>
  methodologyVersion: string
}

function vector(value: number | number[] | undefined, horizon: number, name: string, min: number, max: number, positiveOnly = false): number[] {
  if (value === undefined) throw new ValuationInputError("missing_assumption", `${name} is required`)
  const expanded = expandAnnualAssumptions(value, horizon)
  if (expanded.some((v) => !Number.isFinite(v) || v < min || v > max || (positiveOnly && v <= 0))) {
    throw new ValuationInputError("invalid_assumptions", `${name} must be finite and within ${min}..${max}`)
  }
  return expanded
}
function parseForecastRows(rows: ForecastYear[] | undefined, label: string): ForecastYear[] {
  if (!rows?.length) return []
  const parsed = rows.map((row) => forecastYearSchema.safeParse(row))
  const bad = parsed.find((p) => !p.success)
  if (bad && !bad.success) throw new ValuationInputError("invalid_assumptions", `${label}: ${bad.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`)
  return parsed.map((p) => (p as z.ZodSafeParseSuccess<ForecastYear>).data)
}
const forecastFields = ["revenue", "netIncome", "eps", "margin", "salesPerShare", "dilutedShares"] as const
type ForecastField = typeof forecastFields[number]
function overlayYear(model: ForecastYear, analyst: ForecastYear | undefined, override: ForecastYear | undefined): ForecastYear {
  const out: ForecastYear = { ...model }
  const fieldSources: Partial<Record<ForecastField, YearSource>> = {}
  let usedAnalyst = false, usedOverride = false
  for (const field of forecastFields) {
    const value = override?.[field] ?? analyst?.[field] ?? model[field]
    out[field] = value
    if (override?.[field] !== null && override?.[field] !== undefined) { fieldSources[field] = "user-override"; usedOverride = true }
    else if (analyst?.[field] !== null && analyst?.[field] !== undefined) { fieldSources[field] = "analyst"; usedAnalyst = true }
    else fieldSources[field] = "model"
  }
  out.source = usedOverride ? "user-override" : usedAnalyst ? "analyst" : "model"
  const primary = usedOverride ? override : usedAnalyst ? analyst : model
  out.sourceLabel = primary?.sourceLabel ?? model.sourceLabel
  out.sourceUrl = primary?.sourceUrl ?? model.sourceUrl
  out.asOf = primary?.asOf ?? model.asOf
  out.periodEnd = primary?.periodEnd ?? model.periodEnd
  out.currency = primary?.currency ?? model.currency
  out.shareBasis = primary?.shareBasis ?? model.shareBasis
  out.shareAsOf = primary?.shareAsOf ?? model.shareAsOf
  ;(out as ForecastYear & { fieldSources?: Partial<Record<ForecastField, YearSource>> }).fieldSources = fieldSources
  return out
}

/** Build explicit optimistic/base/pessimistic grids; no default zero years. */
export function buildForecastScenarios(input: ForecastGridInput): ForecastGrid {
  const asOf = input.asOf ?? new Date().toISOString()
  clock(asOf)
  if (!text.safeParse(input.listingKey).success || !/^[A-Z]{3}$/.test(input.currency) || !text.safeParse(input.shareBasis).success || !z.iso.date().safeParse(input.shareAsOf).success) {
    throw new ValuationInputError("invalid_assumptions", "Listing, currency, share basis and share date are required")
  }
  if (!Number.isInteger(input.horizon) || input.horizon < 1 || input.horizon > 30 || !Number.isInteger(input.baseline.year)) throw new ValuationInputError("invalid_horizon", "Baseline year and 1..30 horizon are required")
  if (input.shareAsOf > asOf.slice(0, 10)) throw new ValuationInputError("future_source", "Share basis cannot be in the future")
  const baseline = input.baseline
  if (baseline.revenue !== null && (!Number.isFinite(baseline.revenue) || baseline.revenue <= 0)) throw new ValuationInputError("invalid_baseline", "Revenue must be positive")
  if (baseline.eps !== null && !Number.isFinite(baseline.eps)) throw new ValuationInputError("invalid_baseline", "EPS must be finite")
  if (baseline.dilutedShares !== null && (!Number.isFinite(baseline.dilutedShares) || baseline.dilutedShares <= 0)) throw new ValuationInputError("invalid_baseline", "Diluted shares must be positive")
  const actual = parseForecastRows(input.actualYears, "actualYears").sort((a, b) => a.year - b.year)
  const analyst = parseForecastRows(input.analystYears, "analystYears")
  const overrides = parseForecastRows(input.overrides, "overrides")
  if (actual.some((r) => r.source !== "actual")) throw new ValuationInputError("invalid_provenance", "actualYears must contain actual rows")
  if (analyst.some((r) => r.source !== "analyst")) throw new ValuationInputError("invalid_provenance", "analystYears must contain analyst rows")
  if (overrides.some((r) => r.source !== "user-override")) throw new ValuationInputError("invalid_provenance", "overrides must contain user-override rows")
  for (const row of actual) validateForecastRow(row, baseline.year)
  for (const row of [...analyst, ...overrides]) {
    if (row.year <= baseline.year) throw new ValuationInputError("actual_read_only", "Forecast rows must follow the baseline year; actual history is read-only")
    validateForecastRow(row, baseline.year)
  }
  const scenarios = {} as Record<ScenarioKey, ForecastYear[]>
  for (const key of ["optimistic", "base", "pessimistic"] as ScenarioKey[]) {
    const path = input.paths[key]
    if (!path) throw new ValuationInputError("missing_assumption", `${key} path is required`)
    const revenueGrowth = path.mode === "revenue" ? vector(path.revenueGrowth, input.horizon, `${key}.revenueGrowth`, -100, 100) : []
    const epsGrowth = path.mode === "eps" ? vector(path.epsGrowth, input.horizon, `${key}.epsGrowth`, -100, 100) : []
    const margins = path.mode === "revenue" ? vector(path.margin, input.horizon, `${key}.margin`, -100, 100) : []
    const shareVector = path.dilutedShares === undefined ? [] : vector(path.dilutedShares, input.horizon, `${key}.dilutedShares`, 1e-9, 1e19, true)
    if (path.mode === "revenue" && (baseline.revenue === null || baseline.revenue <= 0)) throw new ValuationInputError("missing_baseline", "Revenue-mode baseline revenue is required")
    if (path.mode === "eps" && baseline.eps === null) throw new ValuationInputError("missing_baseline", "EPS-mode baseline EPS is required")
    let prior: ForecastBaseline = { ...baseline }
    const rows: ForecastYear[] = []
    for (let i = 1; i <= input.horizon; i++) {
      const year = baseline.year + i
      const shares = shareVector.length ? shareVector[i - 1] : prior.dilutedShares
      let model: ForecastYear
      if (path.mode === "revenue") {
        if (shares === null || shares === undefined) {
          const revenue = prior.revenue! * (1 + revenueGrowth[i - 1] / 100), netIncome = revenue * margins[i - 1] / 100
          if (![revenue, netIncome].every(Number.isFinite)) throw new ValuationInputError("non_finite_result", "Model year is not finite")
          model = { year, source: "model", revenue, netIncome, eps: null, margin: margins[i - 1], salesPerShare: null,
            dilutedShares: null, sourceLabel: "explicit_user_assumptions", sourceUrl: null, asOf: null, periodEnd: null, currency: null, shareBasis: null, shareAsOf: null }
        } else {
          model = modelForecastYear(prior.revenue!, revenueGrowth[i - 1], margins[i - 1], shares, year)
        }
      } else {
        const eps = prior.eps! * (1 + epsGrowth[i - 1] / 100)
        if (!Number.isFinite(eps)) throw new ValuationInputError("non_finite_result", "EPS path is not finite")
        model = { year, source: "model", revenue: null, netIncome: null, eps, margin: null, salesPerShare: null,
          dilutedShares: shares, sourceLabel: "explicit_eps_growth", sourceUrl: null, asOf: null, periodEnd: null, currency: null, shareBasis: null, shareAsOf: null }
      }
      const analystRow = analyst.find((r) => r.year === year)
      const overrideRow = overrides.find((r) => r.year === year)
      const row = overlayYear(model, analystRow, overrideRow)
      rows.push(row)
      prior = { year, revenue: row.revenue, netIncome: row.netIncome, eps: row.eps, salesPerShare: row.salesPerShare, dilutedShares: row.dilutedShares }
    }
    scenarios[key] = rows
  }
  return { listingKey: input.listingKey, currency: input.currency, shareBasis: input.shareBasis, shareAsOf: input.shareAsOf,
    evaluatedAt: asOf, baselineYear: baseline.year, horizon: input.horizon, actual, scenarios, methodologyVersion: DIVIDEND_METHODOLOGY }
}

function marketFor(input: WorkbenchRequest, context: WorkbenchContext): MarketComparisonInput | null {
  if (context.market !== undefined) return context.market
  if (context.price === undefined || context.price === null) return null
  return { listingKey: input.listingKey, price: context.price, currency: context.priceCurrency ?? input.currency,
    shareBasis: input.shareBasis, shareAsOf: input.shareAsOf, asOf: context.priceAsOf ?? context.asOf ?? input.source.asOf }
}
function comparisonFor(input: WorkbenchRequest, value: number, context: WorkbenchContext, asOf: string) {
  return calculateValueComparison(value, input, marketFor(input, context), asOf)
}
function requireMultiple(input: WorkbenchRequest, method: "pe" | "ps" | "earnings") {
  const value = method === "ps" ? input.exitPs ?? input.terminalMultiple : input.exitPe ?? input.terminalMultiple
  if (value === null || !Number.isFinite(value) || value <= 0) throw new ValuationInputError("invalid_multiple", "A positive exit multiple is required")
  return value
}
function targetYear(input: WorkbenchRequest) { return resolveBaselineYear(input) + input.horizon }
function forecastRow(input: WorkbenchRequest, year: number) { return input.forecast.find((r) => r.year === year) ?? null }
function annualFlows(input: WorkbenchRequest, field: "eps" | "salesPerShare", projected: DiscountedYear[]) {
  const target = targetYear(input), baselineYear = resolveBaselineYear(input)
  let usedForecast = false
  const years = projected.map((year) => {
    const row = input.forecast.find((r) => r.year === baselineYear + year.yearIndex)
    const value = row?.[field]
    if (value !== null && value !== undefined) { usedForecast = true; return { ...year, flow: value, presentValue: value / year.discountFactor } }
    return year
  })
  if (!years.length || years.some((y) => !Number.isFinite(y.flow) || !Number.isFinite(y.presentValue))) throw new ValuationInputError("non_finite_result", "Forecast flow is not finite")
  return { years, usedForecast, target: forecastRow(input, target) }
}
export interface PriceReturn {
  currentPrice: number | null
  futurePrice: number | null
  appreciation: number | null
  cagr: number | null
  label: string
  reason: string | null
}
/** Undiscounted price appreciation/CAGR; dividends are never added. */
export function calculatePriceReturn(currentPrice: number | null | undefined, futurePrice: number | null | undefined, horizon: number, label = "model_price_appreciation_excluding_dividends"): PriceReturn {
  const unavailable = (reason: string): PriceReturn => ({ currentPrice: currentPrice ?? null, futurePrice: futurePrice ?? null, appreciation: null, cagr: null, label, reason })
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 30) return unavailable("invalid_horizon")
  if (currentPrice === null || currentPrice === undefined || !Number.isFinite(currentPrice) || currentPrice <= 0) return unavailable("missing_price")
  if (futurePrice === null || futurePrice === undefined || !Number.isFinite(futurePrice) || futurePrice <= 0) return unavailable("nonpositive_future_price")
  const ratio = futurePrice / currentPrice, appreciation = 100 * (ratio - 1), cagr = 100 * (ratio ** (1 / horizon) - 1)
  if (![ratio, appreciation, cagr].every(Number.isFinite)) return unavailable("non_finite_result")
  return { currentPrice, futurePrice, appreciation, cagr, label, reason: null }
}
export interface MultipleBound {
  source: MultiplePreset["source"]
  label: string | null
  min: number
  max: number
  asOf: string | null
  futurePriceMin: number
  futurePriceMax: number
  presentValueMin: number
  presentValueMax: number
}
function buildBounds(presets: MultiplePreset[], unitFlow: number, discountFactor: number, presentValueFlows: number): MultipleBound[] {
  if (!Number.isFinite(unitFlow) || !Number.isFinite(discountFactor) || discountFactor <= 0) throw new ValuationInputError("non_finite_result", "Invalid discount factor for preset bounds")
  return presets.flatMap((preset) => {
    if (preset.min === null || preset.max === null) return []
    const futurePriceMin = unitFlow * preset.min, futurePriceMax = unitFlow * preset.max
    const presentValueMin = presentValueFlows + futurePriceMin / discountFactor, presentValueMax = presentValueFlows + futurePriceMax / discountFactor
    if (![futurePriceMin, futurePriceMax, presentValueMin, presentValueMax].every(Number.isFinite)) throw new ValuationInputError("non_finite_result", "Preset bounds are not finite")
    return [{ source: preset.source, label: preset.label, min: preset.min, max: preset.max, asOf: preset.asOf, futurePriceMin, futurePriceMax, presentValueMin, presentValueMax }]
  })
}
function resultBase(input: WorkbenchRequest, method: WorkbenchMethod, asOf: string) {
  return { method, scenario: input.scenario, listingKey: input.listingKey, methodologyVersion: DIVIDEND_METHODOLOGY,
    currency: input.currency, unit: "currency_per_share" as const, shareBasis: input.shareBasis, shareAsOf: input.shareAsOf,
    evaluatedAt: asOf, projectionBasis: "annual_steps_after_baseline" as const, source: input.source, assumptions: input,
    forecast: input.forecast, limitations: [] as string[] }
}
function wrongMethod(actual: WorkbenchMethod, expected: WorkbenchMethod) {
  if (actual !== expected) throw new ValuationInputError("wrong_method", `Expected ${expected}`)
}

/** Earnings P/E exit price: P_N = EPS_N * PE_exit; V = P_N / d_N. */
export function calculateEarningsMultiple(raw: unknown, context: WorkbenchContext = {}) {
  const asOf = context.asOf ?? new Date().toISOString(), input = validateWorkbenchRequest(raw, asOf)
  wrongMethod(input.method, "pe")
  const multiple = requireMultiple(input, "pe"), growth = expandAnnualAssumptions(input.stageGrowth, input.horizon), discounts = expandAnnualAssumptions(input.discountRate, input.horizon)
  const projected = discountAnnualFlows(input.perShareBaseline, growth, discounts), flow = annualFlows(input, "eps", projected)
  const last = flow.years.at(-1)!, futurePrice = last.flow * multiple, presentValue = futurePrice / last.discountFactor
  if (!Number.isFinite(futurePrice) || !Number.isFinite(presentValue) || last.flow <= 0) throw new ValuationInputError("nonpositive_earnings", "P/E requires positive future EPS")
  const comparison = comparisonFor(input, presentValue, context, asOf)
  return { ...resultBase(input, "pe", asOf), projectionBasis: flow.usedForecast ? "source_forecast_with_explicit_assumptions" as const : "explicit_annual_assumptions" as const,
    years: flow.years, presentValueFlows: 0, terminalValueAtHorizon: futurePrice, presentValueTerminal: presentValue,
    intrinsicValue: presentValue, futurePrice, priceReturn: calculatePriceReturn(comparison.price, futurePrice, input.horizon, "exit_price_appreciation_excluding_dividends"),
    bounds: buildBounds(input.presets, last.flow, last.discountFactor, 0), comparison, limitations: ["exit_price_not_dcf", "excluding_dividends"] }
}

/** Revenue P/S exit price: P_N = SP_N * PS_exit; V = P_N / d_N. */
export function calculateRevenueMultiple(raw: unknown, context: WorkbenchContext = {}) {
  const asOf = context.asOf ?? new Date().toISOString(), input = validateWorkbenchRequest(raw, asOf)
  wrongMethod(input.method, "ps")
  const multiple = requireMultiple(input, "ps"), growth = expandAnnualAssumptions(input.stageGrowth, input.horizon), discounts = expandAnnualAssumptions(input.discountRate, input.horizon)
  const projected = discountAnnualFlows(input.perShareBaseline, growth, discounts), flow = annualFlows(input, "salesPerShare", projected)
  const last = flow.years.at(-1)!, futurePrice = last.flow * multiple, presentValue = futurePrice / last.discountFactor
  if (!Number.isFinite(futurePrice) || !Number.isFinite(presentValue) || last.flow <= 0) throw new ValuationInputError("nonpositive_sales", "P/S requires positive future sales/share")
  const comparison = comparisonFor(input, presentValue, context, asOf)
  return { ...resultBase(input, "ps", asOf), projectionBasis: flow.usedForecast ? "source_forecast_with_explicit_assumptions" as const : "explicit_annual_assumptions" as const,
    years: flow.years, presentValueFlows: 0, terminalValueAtHorizon: futurePrice, presentValueTerminal: presentValue,
    intrinsicValue: presentValue, futurePrice, priceReturn: calculatePriceReturn(comparison.price, futurePrice, input.horizon, "exit_price_appreciation_excluding_dividends"),
    bounds: buildBounds(input.presets, last.flow, last.discountFactor, 0), comparison, limitations: ["exit_price_not_dcf", "excluding_dividends", "valid_with_negative_eps"] }
}

/** Discounted earnings proxy: sum(EPS_y/d_y) + EPS_N*PE_exit/d_N; not cash flow. */
export function calculateDiscountedEarnings(raw: unknown, context: WorkbenchContext = {}) {
  const asOf = context.asOf ?? new Date().toISOString(), input = validateWorkbenchRequest(raw, asOf)
  wrongMethod(input.method, "earnings")
  const multiple = requireMultiple(input, "earnings"), growth = expandAnnualAssumptions(input.stageGrowth, input.horizon), discounts = expandAnnualAssumptions(input.discountRate, input.horizon)
  const projected = discountAnnualFlows(input.perShareBaseline, growth, discounts), flow = annualFlows(input, "eps", projected)
  const last = flow.years.at(-1)!, presentValueFlows = flow.years.reduce((sum, y) => sum + y.presentValue, 0)
  const futurePrice = last.flow * multiple, presentValueTerminal = futurePrice / last.discountFactor, intrinsicValue = presentValueFlows + presentValueTerminal
  if (![presentValueFlows, futurePrice, presentValueTerminal, intrinsicValue].every(Number.isFinite) || last.flow <= 0) throw new ValuationInputError("nonpositive_earnings", "Discounted earnings requires positive future EPS")
  const comparison = comparisonFor(input, intrinsicValue, context, asOf)
  return { ...resultBase(input, "earnings", asOf), projectionBasis: flow.usedForecast ? "source_forecast_with_explicit_assumptions" as const : "explicit_annual_assumptions" as const,
    years: flow.years, presentValueFlows, terminalValueAtHorizon: futurePrice, presentValueTerminal, intrinsicValue, futurePrice,
    priceReturn: calculatePriceReturn(comparison.price, futurePrice, input.horizon, "terminal_price_proxy_appreciation_excluding_dividends"),
    bounds: buildBounds(input.presets, last.flow, last.discountFactor, presentValueFlows), comparison,
    limitations: ["discounted_earnings_proxy_not_cash_flow", "terminal_multiple_may_include_retained_earnings", "excluding_dividends"] }
}

/** Dispatch all five models; DCF/DDM delegate to the immutable #66 engine. */
export function calculateWorkbench(raw: unknown, context: WorkbenchContext = {}) {
  const asOf = context.asOf ?? new Date().toISOString(), input = validateWorkbenchRequest(raw, asOf)
  if (input.method === "pe") return calculateEarningsMultiple(input, { ...context, asOf })
  if (input.method === "ps") return calculateRevenueMultiple(input, { ...context, asOf })
  if (input.method === "earnings") return calculateDiscountedEarnings(input, { ...context, asOf })
  const { method, forecast: _forecast, presets, baselineYear: _baselineYear, exitPe: _exitPe, exitPs: _exitPs, ...cashFlow } = input
  const cashInput = { ...cashFlow, model: method,
    source: { kind: input.source.kind, label: input.source.label, asOf: input.source.asOf, coverageComplete: input.source.coverageComplete },
    terminalMultiple: input.terminalMultiple ?? undefined, terminalGrowth: input.terminalGrowth ?? undefined,
    terminalDiscountRate: input.terminalDiscountRate ?? undefined }
  const result = method === "dcf" ? calculateDcf(cashInput, { asOf, market: marketFor(input, context) }) : calculateDdm(cashInput, { asOf, market: marketFor(input, context) })
  const last = result.years.at(-1)!, futurePrice = result.terminalValueAtHorizon
  return { ...result, method, scenario: input.scenario, forecast: input.forecast,
    futurePrice, priceReturn: calculatePriceReturn(result.comparison.price, futurePrice, input.horizon, "terminal_price_proxy_appreciation_excluding_dividends"),
    bounds: buildBounds(presets, last.flow, last.discountFactor, 0), limitations: ["terminal_price_proxy_not_guaranteed_quote", "excluding_dividends"] }
}

export interface MultipleSample {
  date: string
  price: number
  earningsPerShare?: number | null
  salesPerShare?: number | null
  denominatorKnownAt: string
  currency?: string | null
  shareBasis?: string | null
  shareAsOf?: string | null
}
export interface ConsensusAnalystMultiple {
  analyst: string
  multiple: number
  horizon: number
  basis: WorkbenchBasis
  denominator: number
  denominatorAsOf: string
  targetPrice?: number | null
}
export interface ConsensusPresetInput {
  label?: string | null
  asOf: string
  horizon: number
  basis: WorkbenchBasis
  analysts: ConsensusAnalystMultiple[]
}
export interface MultiplePresetInput {
  metric: "pe" | "ps"
  asOf: string
  currency: string
  shareBasis: string
  shareAsOf: string
  historical?: MultipleSample[] | null
  consensus?: ConsensusPresetInput | null
}
export interface BuiltMultiplePresets {
  presets: MultiplePreset[]
  historical: { preset: MultiplePreset | null; reason: string | null; observations: number; required: number }
  consensus: { preset: MultiplePreset | null; reason: string | null; analysts: number; required: number }
  methodologyVersion: string
}
function quantile(values: number[], percentile: number): number | null {
  if (!values.length || values.some((v) => !Number.isFinite(v)) || !Number.isFinite(percentile) || percentile < 0 || percentile > 1) return null
  const sorted = [...values].sort((a, b) => a - b), h = (sorted.length - 1) * percentile, fraction = h - Math.floor(h)
  return (1 - fraction) * sorted[Math.floor(h)] + fraction * sorted[Math.ceil(h)]
}
function quarterEnd(date: string): { year: number; quarter: number; index: number } | null {
  if (!z.iso.date().safeParse(date).success) return null
  const d = new Date(`${date}T00:00:00Z`), month = d.getUTCMonth() + 1
  if (![3, 6, 9, 12].includes(month)) return null
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), month, 0)).getUTCDate()
  if (d.getUTCDate() !== lastDay) return null
  const quarter = month / 3
  return { year: d.getUTCFullYear(), quarter, index: d.getUTCFullYear() * 4 + quarter - 1 }
}
function historicalPreset(input: MultiplePresetInput): BuiltMultiplePresets["historical"] {
  const required = 20, empty = { preset: null, reason: "missing_history", observations: 0, required }
  if (!input.historical?.length) return empty
  const dated = input.historical.map((sample) => {
    const q = quarterEnd(sample.date)
    const denominator = input.metric === "pe" ? sample.earningsPerShare : sample.salesPerShare
    const valid = q && sample.date <= input.asOf.slice(0, 10) && Number.isFinite(sample.price) && sample.price > 0 &&
      denominator !== null && denominator !== undefined && Number.isFinite(denominator) && denominator > 0 &&
      (!sample.currency || sample.currency === input.currency) && (!sample.shareBasis || sample.shareBasis === input.shareBasis) &&
      (!sample.shareAsOf || sample.shareAsOf === input.shareAsOf) && knownBy(sample.denominatorKnownAt, input.asOf) &&
      Date.parse(sample.denominatorKnownAt) <= Date.parse(`${sample.date}T00:00:00Z`)
    return { q, ratio: valid ? sample.price / denominator! : null, date: sample.date }
  }).sort((a, b) => (a.q?.index ?? 0) - (b.q?.index ?? 0))
  let best: { ratio: number; date: string; index: number }[] = []
  let run: { ratio: number; date: string; index: number }[] = []
  for (const sample of dated) {
    if (!sample.q || sample.ratio === null || !Number.isFinite(sample.ratio)) { run = []; continue }
    if (run.length && sample.q.index !== run[run.length - 1].index + 1) run = []
    run.push({ ratio: sample.ratio, date: sample.date, index: sample.q.index })
    if (run.length > required) run = run.slice(-required)
    if (run.length >= required && run.length >= best.length) best = [...run]
  }
  if (best.length < required) return { preset: null, reason: "incomplete_coverage", observations: best.length, required }
  const values = best.map((s) => s.ratio), min = quantile(values, .25), max = quantile(values, .75)
  if (min === null || max === null || min > max) return { preset: null, reason: "invalid_ratio", observations: best.length, required }
  const date = best.at(-1)!.date
  return { preset: { source: "historical", label: `historical_5y_${input.metric}_q25_q75`, min, max, asOf: `${date}T00:00:00Z` }, reason: null, observations: best.length, required }
}
function consensusPreset(input: MultiplePresetInput): BuiltMultiplePresets["consensus"] {
  const required = 3, empty = { preset: null, reason: "missing_consensus", analysts: 0, required }
  if (!input.consensus?.analysts.length) return empty
  const c = input.consensus, analysts = c.analysts
  const names = new Set(analysts.map((a) => a.analyst.trim().toLowerCase()))
  const valid = names.size >= required && analysts.every((a) => a.analyst.trim() && Number.isFinite(a.multiple) && a.multiple > 0 && a.multiple <= 1000 &&
    a.horizon === c.horizon && a.basis === c.basis && Number.isFinite(a.denominator) && a.denominator > 0 && knownBy(a.denominatorAsOf, c.asOf) &&
    (a.targetPrice === null || a.targetPrice === undefined || (Number.isFinite(a.targetPrice) && a.targetPrice > 0 && Math.abs(a.targetPrice / a.denominator - a.multiple) <= 1e-6 * Math.max(1, a.multiple))))
  if (!valid) return { preset: null, reason: "incompatible_consensus", analysts: names.size, required }
  const values = analysts.map((a) => a.multiple), min = Math.min(...values), max = Math.max(...values)
  return { preset: { source: "consensus", label: c.label?.trim() || `consensus_${c.horizon}y_${c.basis}`, min, max, asOf: c.asOf }, reason: null, analysts: names.size, required }
}
/** Historical/consensus presets are evidence only; custom remains user input. */
export function buildMultiplePresets(input: MultiplePresetInput): BuiltMultiplePresets {
  clock(input.asOf)
  if (!["pe", "ps"].includes(input.metric) || !/^[A-Z]{3}$/.test(input.currency) || !text.safeParse(input.shareBasis).success || !z.iso.date().safeParse(input.shareAsOf).success || input.shareAsOf > input.asOf.slice(0, 10)) {
    throw new ValuationInputError("invalid_assumptions", "Preset metric, currency, share basis and share date are required")
  }
  const historical = historicalPreset(input), consensus = consensusPreset(input)
  return { presets: [historical.preset, consensus.preset].filter((p): p is MultiplePreset => p !== null), historical, consensus, methodologyVersion: DIVIDEND_METHODOLOGY }
}