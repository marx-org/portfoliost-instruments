/** Pure per-share FCFE DCF/DDM (#66). Not a ledger, provider or review write service. */
import { z } from "zod"
import { DIVIDEND_METHODOLOGY } from "./dividend-research-methodology.js"

export class ValuationInputError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = "ValuationInputError" }
}
const text = z.string().min(1).max(256).refine((s) => s.trim().length > 0)
const positive = z.number().positive().max(1e19)
export const annualGrowthSchema = z.number().gt(-100).max(100)
export const annualDiscountSchema = z.number().positive().max(100)
export const exitMultipleSchema = z.number().positive().max(1000)
const growth = z.union([annualGrowthSchema, z.array(annualGrowthSchema).min(1).max(30)])
const discount = z.union([annualDiscountSchema, z.array(annualDiscountSchema).min(1).max(30)])
const sourceSchema = z.strictObject({ kind: z.enum(["provider", "user"]), label: text, asOf: z.iso.datetime(), coverageComplete: z.boolean() })
const common = z.strictObject({
  listingKey: text,
  scenario: z.enum(["optimistic", "base", "pessimistic"]),
  basis: z.enum(["TTM", "forward"]),
  perShareBaseline: positive,
  currency: z.string().regex(/^[A-Z]{3}$/),
  shareBasis: text,
  shareAsOf: z.iso.date(),
  source: sourceSchema,
  horizon: z.number().int().min(1).max(30),
  stageGrowth: growth,
  discountRate: discount,
  terminalMode: z.enum(["growth", "multiple"]),
  terminalGrowth: z.number().gt(-100).max(20).optional(),
  terminalMultiple: exitMultipleSchema.optional(),
  terminalDiscountRate: annualDiscountSchema.optional(),
})
/** Internal model schema; generated HTTP operations are mapped by the later endpoint task. */
export const valuationScenarioSchema = z.discriminatedUnion("model", [
  common.extend({ model: z.literal("dcf"), cashFlowBasis: z.literal("FCFE") }),
  common.extend({ model: z.literal("ddm"), dividendBasis: z.enum(["regular_paid_TTM", "confirmed_forward_annual", "custom_dividend"]) }),
]).superRefine((v, ctx) => {
  const error = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message })
  if (Array.isArray(v.stageGrowth) && v.stageGrowth.length !== v.horizon) error("stageGrowth", "Annual vector must match horizon")
  if (Array.isArray(v.discountRate) && v.discountRate.length !== v.horizon) error("discountRate", "Annual vector must match horizon")
  if (v.source.kind === "provider" && !v.source.coverageComplete) error("source", "Provider baseline coverage must be evidenced")
  if (v.model === "ddm") {
    if (v.terminalMode !== "growth") error("terminalMode", "DDM supports terminal dividend perpetuity only")
    if (v.dividendBasis === "custom_dividend" && v.source.kind !== "user") error("source", "Custom dividend is a user assumption")
    if (v.dividendBasis === "regular_paid_TTM" && v.basis !== "TTM") error("basis", "Paid TTM dividend basis required")
    if (v.dividendBasis === "confirmed_forward_annual" && v.basis !== "forward") error("basis", "Forward annual dividend basis required")
  }
  if (v.terminalMode === "growth") {
    if (v.terminalGrowth === undefined) error("terminalGrowth", "Terminal growth required")
    if (v.terminalMultiple !== undefined) error("terminalMultiple", "Unused multiple is not a growth assumption")
    const r = v.terminalDiscountRate ?? (Array.isArray(v.discountRate) ? undefined : v.discountRate)
    if (r === undefined) error("terminalDiscountRate", "Variable discount vector needs an explicit terminal rate")
    else if (v.terminalGrowth !== undefined && r <= v.terminalGrowth) error("terminalGrowth", "Discount rate must exceed terminal growth (r > g)")
  } else {
    if (v.terminalMultiple === undefined) error("terminalMultiple", "Exit multiple required")
    if (v.terminalGrowth !== undefined || v.terminalDiscountRate !== undefined) error("terminalMode", "Multiple mode cannot use perpetuity assumptions")
  }
})
export type ValuationScenario = z.infer<typeof valuationScenarioSchema>
export interface MarketComparisonInput {
  listingKey: string
  price: number | null
  currency: string | null
  shareBasis: string | null
  shareAsOf: string | null
  asOf: string | null
}
export interface ValuationContext { asOf?: string; market?: MarketComparisonInput | null }

export function validateValuationScenario(raw: unknown, asOf = new Date().toISOString()): ValuationScenario {
  if (!z.iso.datetime().safeParse(asOf).success) throw new ValuationInputError("invalid_clock", "UTC valuation clock required")
  const result = valuationScenarioSchema.safeParse(raw)
  if (!result.success) throw new ValuationInputError("invalid_assumptions", result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "))
  const input = result.data
  if (Date.parse(input.source.asOf) > Date.parse(asOf) || input.shareAsOf > asOf.slice(0, 10)) throw new ValuationInputError("future_source", "Baseline/source/share basis must be known by the valuation clock")
  return input
}
export function expandAnnualAssumptions(value: number | number[], horizon: number): number[] {
  // Guard at the allocation boundary, not only in an upstream Zod caller.
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 30) {
    throw new ValuationInputError("invalid_horizon", "Annual allocation horizon must be an integer 1..30")
  }
  if (Array.isArray(value)) {
    if (value.length !== horizon || value.some((v) => !Number.isFinite(v))) throw new ValuationInputError("invalid_vector", "Annual vector must be finite and match horizon")
  } else if (!Number.isFinite(value)) {
    throw new ValuationInputError("invalid_vector", "Annual assumption must be finite")
  }
  return Array.isArray(value) ? [...value] : Array(horizon).fill(value)
}
export interface DiscountedYear { yearIndex: number; flow: number; growthPercent: number; discountPercent: number; discountFactor: number; presentValue: number }
/** Shared annual discount primitive for the later workbench models. Values are not rounded here. */
export function discountAnnualFlows(baseline: number, growth: number[], discounts: number[]): DiscountedYear[] {
  if (!Number.isFinite(baseline) || growth.length < 1 || growth.length > 30 || discounts.length !== growth.length ||
      growth.some((v) => !Number.isFinite(v) || v <= -100 || v > 100) || discounts.some((v) => !Number.isFinite(v) || v <= 0 || v > 100)) {
    throw new ValuationInputError("invalid_vector", "Discounted annual inputs must be finite, bounded and match horizon")
  }
  let flow = baseline, factor = 1
  return growth.map((g, index) => {
    flow *= 1 + g / 100
    factor *= 1 + discounts[index] / 100
    const presentValue = flow / factor
    if (![flow, factor, presentValue].every(Number.isFinite) || factor <= 0) throw new ValuationInputError("non_finite_result", "Assumptions produce an invalid discounted value")
    return { yearIndex: index + 1, flow, growthPercent: g, discountPercent: discounts[index], discountFactor: factor, presentValue }
  })
}

/** Comparison is separate from intrinsic native value, with no FX/ADR inference. */
export function calculateValueComparison(value: number, basis: { listingKey: string; currency: string; shareBasis: string; shareAsOf: string }, market: MarketComparisonInput | null | undefined, asOf: string) {
  const unavailable = (reason: string) => ({ price: null, difference: null, upside: null, marginOfSafety: null, reason })
  if (!z.iso.datetime().safeParse(asOf).success) return unavailable("invalid_clock")
  if (!market || market.price === null || !Number.isFinite(market.price) || market.price <= 0) return unavailable("missing_price")
  if (market.listingKey !== basis.listingKey) return unavailable("incompatible_listing")
  if (!market.currency || market.currency !== basis.currency) return unavailable("incompatible_currency")
  if (market.shareBasis !== basis.shareBasis || market.shareAsOf !== basis.shareAsOf) return unavailable("unknown_share_basis")
  if (!market.asOf || !z.iso.datetime().safeParse(market.asOf).success || Date.parse(market.asOf) > Date.parse(asOf) || (Date.parse(asOf) - Date.parse(market.asOf)) / 86400000 > 7) return unavailable("missing_price_time")
  const difference = value - market.price, upside = 100 * difference / market.price
  const marginOfSafety = value > 0 ? 100 * difference / value : null
  if (!Number.isFinite(difference) || !Number.isFinite(upside) || (marginOfSafety !== null && !Number.isFinite(marginOfSafety))) return unavailable("non_finite_result")
  return { price: market.price, difference, upside, marginOfSafety, reason: null }
}

function calculate(raw: unknown, context: ValuationContext, requiredModel: "dcf" | "ddm") {
  const asOf = context.asOf ?? new Date().toISOString(), input = validateValuationScenario(raw, asOf)
  if (input.model !== requiredModel) throw new ValuationInputError("wrong_model", `Expected ${requiredModel}`)
  const growth = expandAnnualAssumptions(input.stageGrowth, input.horizon), discounts = expandAnnualAssumptions(input.discountRate, input.horizon)
  const years = discountAnnualFlows(input.perShareBaseline, growth, discounts), last = years.at(-1)!
  const terminalRate = input.terminalDiscountRate ?? (Array.isArray(input.discountRate) ? null : input.discountRate)
  const terminalValueAtHorizon = input.terminalMode === "multiple" ? last.flow * input.terminalMultiple! : last.flow * (1 + input.terminalGrowth! / 100) / ((terminalRate! - input.terminalGrowth!) / 100)
  const presentValueFlows = years.reduce((sum, year) => sum + year.presentValue, 0)
  const presentValueTerminal = terminalValueAtHorizon / last.discountFactor
  const intrinsicValue = presentValueFlows + presentValueTerminal
  if (![terminalValueAtHorizon, presentValueFlows, presentValueTerminal, intrinsicValue].every(Number.isFinite)) throw new ValuationInputError("non_finite_result", "Assumptions produce an invalid terminal value")
  return { model: input.model, scenario: input.scenario, listingKey: input.listingKey, methodologyVersion: DIVIDEND_METHODOLOGY,
    currency: input.currency, unit: "currency_per_share" as const, shareBasis: input.shareBasis, shareAsOf: input.shareAsOf, evaluatedAt: asOf,
    projectionBasis: "annual_steps_after_valuation_date" as const, source: input.source, assumptions: input, years,
    presentValueFlows, presentValueTerminal, terminalValueAtHorizon, intrinsicValue,
    comparison: calculateValueComparison(intrinsicValue, input, context.market, asOf) }
}
export function calculateDcf(raw: unknown, context: ValuationContext = {}) { return calculate(raw, context, "dcf") }
export function calculateDdm(raw: unknown, context: ValuationContext = {}) { return calculate(raw, context, "ddm") }

export interface ScenarioDefaultCandidate {
  listingKey: string
  value: number | null
  currency: string | null
  basis: "TTM" | "forward"
  definition: "FCFE" | "generic_FCF" | "regular_paid_TTM" | "confirmed_forward_annual" | "last_payment" | "unknown"
  shareBasis: string | null
  shareAsOf: string | null
  asOf: string | null
  source: string | null
  coverageComplete: boolean
}
/** Only evidenced source values autofill; UI horizon is not a financial assumption. */
export function buildScenarioDefaults(model: "dcf" | "ddm", candidate: ScenarioDefaultCandidate | null, asOf = new Date().toISOString()) {
  const empty = { model, perShareBaseline: null, currency: null, listingKey: candidate?.listingKey ?? null, shareBasis: null, shareAsOf: null,
    horizon: 5, stageGrowth: null, discountRate: null, terminalGrowth: null, terminalMultiple: null, computeAvailable: false, source: null }
  const unavailable = (reason: string) => ({ ...empty, baselineAvailable: false, reason, methodologyVersion: DIVIDEND_METHODOLOGY })
  if (!z.iso.datetime().safeParse(asOf).success) return unavailable("invalid_clock")
  if (!candidate) return unavailable("missing_input")
  if (!candidate.listingKey.trim() || candidate.listingKey.length > 256) return unavailable("missing_listing")
  if (!["TTM", "forward"].includes(candidate.basis)) return unavailable("incompatible_basis")
  if (model === "dcf" && candidate.definition !== "FCFE") return unavailable("unsupported_fcfe")
  if (model === "ddm" && !["regular_paid_TTM", "confirmed_forward_annual"].includes(candidate.definition)) return unavailable("unsupported_dividend_basis")
  if (candidate.coverageComplete !== true || !candidate.source?.trim()) return unavailable("incomplete_coverage")
  if (candidate.value === null || !Number.isFinite(candidate.value) || candidate.value <= 0 || candidate.value > 1e19) return unavailable("nonpositive_baseline")
  if (!candidate.currency || !/^[A-Z]{3}$/.test(candidate.currency)) return unavailable("unknown_currency")
  if (!candidate.shareBasis?.trim() || !candidate.shareAsOf || !z.iso.date().safeParse(candidate.shareAsOf).success) return unavailable("unknown_share_basis")
  if (!candidate.asOf || !z.iso.datetime().safeParse(candidate.asOf).success || Date.parse(candidate.asOf) > Date.parse(asOf) || candidate.shareAsOf > asOf.slice(0, 10)) return unavailable("missing_publication_time")
  if (model === "ddm" && ((candidate.definition === "regular_paid_TTM" && candidate.basis !== "TTM") || (candidate.definition === "confirmed_forward_annual" && candidate.basis !== "forward"))) return unavailable("incompatible_basis")
  return { ...empty, baselineAvailable: true, reason: null, perShareBaseline: candidate.value, currency: candidate.currency,
    shareBasis: candidate.shareBasis, shareAsOf: candidate.shareAsOf, basis: candidate.basis,
    source: { kind: "provider" as const, label: candidate.source, asOf: candidate.asOf, coverageComplete: true }, methodologyVersion: DIVIDEND_METHODOLOGY }
}
