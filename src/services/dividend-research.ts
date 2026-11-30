/**
 * Dividend-research HTTP aggregation (#68). Read-only: provider stores are
 * read through their existing bounded loaders, authored reviews stay immutable,
 * and the valuation operation never writes a scenario or review.
 */
import { and, asc, desc, eq, inArray } from "drizzle-orm"
import { z } from "zod"
import type { DB } from "../db/index.js"
import { dividendResearchAnalysisEntries as analysisEntries, dividendResearchReviews as reviews, dividends as dividendsTable, priceBars, tickerReference } from "../db/schema.js"
import { providerSymbol, symbolSuffix, venueFreeSymbol } from "../adapters/symbol.js"
import { fetchDividendHistory, fetchFundamentals, fetchMetrics } from "../adapters/cachest.js"
import { getExchangeBySuffix, normalizeAssetType, searchTickerReference } from "../db/tickerref-queries.js"
import { resolveCurrency } from "./instrument-currency.js"
import { loadMetricsThrough, loadStatementsThrough, type StoredRow } from "./fundamentals.js"
import { loadDividendsThrough } from "./dividends-store.js"

import { buildDividendYearSeries, buildFinancialTrendDatasets, dividendObservation, isoDate, type DividendObservation, type YearRange } from "./dividend-research-series.js"
import { annualRegularDps, calculateDividendMetrics, calculateQualityBreakdown, type AnnualObservation, type Fact } from "./dividend-research-metrics.js"
import { DIVIDEND_METHODOLOGY } from "./dividend-research-methodology.js"
import { getLatestReview, getReview, listAnalysis, ReviewBundleError, type AnalysisKind } from "./dividend-research-reviews.js"
import { calculateWorkbench } from "./valuation-workbench.js"
import { ValuationInputError } from "./dividend-valuation.js"
import type { components } from "../generated/api-types.js"

type S = components["schemas"]
type Card = S["DividendResearchData"]
type Review = S["DividendReview"]
type AnalysisItem = S["DividendResearchAnalysisItem"]
type ValuationResult = S["DividendValuationResult"]
type Row = Record<string, unknown>

export class DividendResearchError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) { super(message); this.name = "DividendResearchError" }
}
export interface DividendListing {
  routeSymbol: string
  symbol: string
  listingKey: string
  name: string
  assetType: string
  exchange: string
  countryCode: string | null
}
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const numeric = (row: Row | null | undefined, keys: string[]): number | null => {
  if (!row) return null
  for (const key of keys) {
    const value = row[key]
    if (finite(value)) return value
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value)
  }
  return null
}
const text = (v: unknown): string | null => typeof v === "string" && v.trim() ? v.trim() : null
const statusOf = (value: number | null, partial = false): "available" | "partial" | "unavailable" => value === null ? "unavailable" : partial ? "partial" : "available"

/** Stable exchange::ticker identity; a bare ticker never becomes a listing. */
export async function resolveDividendListing(db: DB, routeSymbol: string): Promise<DividendListing | null> {
  const upper = routeSymbol.toUpperCase().trim()
  if (!upper) return null
  const suffix = symbolSuffix(upper)
  const exchange = suffix ? await getExchangeBySuffix(db, suffix) : null
  const rows = await searchTickerReference(db, upper, 20, exchange)
  const base = venueFreeSymbol(upper).toUpperCase()
  const row = rows.find((r) => r.ticker.toUpperCase() === upper) ??
    rows.find((r) => r.ticker.toUpperCase() === base) ??
    rows.find((r) => r.listingKey.toUpperCase() === upper) ?? rows[0]
  if (!row) return null
  return { routeSymbol: upper, symbol: providerSymbol(upper), listingKey: row.listingKey,
    name: row.name, assetType: normalizeAssetType(row.assetType), exchange: row.exchange, countryCode: row.countryCode }
}

interface LoadedResearch {
  income: StoredRow[]
  balance: StoredRow[]
  cash: StoredRow[]
  quarterlyIncome: StoredRow[]
  dividends: (typeof dividendsTable.$inferSelect)[]
  dividendObservations: DividendObservation[]
  metrics: Row | null
  prices: { dates: string[]; closes: number[]; currency: string | null; stale: boolean } | null
  review: typeof reviews.$inferSelect | null
  analysisCount: number
  fetchedAt: Date | null
}
async function storedPrice(db: DB, symbol: string) {
  const [bar] = await db.select().from(priceBars).where(eq(priceBars.symbol, symbol)).orderBy(desc(priceBars.date)).limit(1)
  if (!bar || !isoDate(bar.date)) return null
  const close = Number(bar.close)
  return Number.isFinite(close) && close > 0 ? { dates: [bar.date], closes: [close], currency: null, stale: false } : null
}
async function settled<T>(promise: Promise<T>): Promise<T | null> {
  try { return await promise } catch { return null }
}
async function loadResearch(db: DB, listing: DividendListing, opts: { now: Date; reviewId?: string | null; analysisLimit?: number }) {
  const now = opts.now
  const [income, balance, cash, quarterlyIncome, dividendRows, metrics, prices, review, analysis] = await Promise.all([
    settled(loadStatementsThrough(db, listing.symbol, { statement: "income", period: "annual" }, () => fetchFundamentals(listing.symbol, "income", "annual"), now)),
    settled(loadStatementsThrough(db, listing.symbol, { statement: "balance", period: "annual" }, () => fetchFundamentals(listing.symbol, "balance", "annual"), now)),
    settled(loadStatementsThrough(db, listing.symbol, { statement: "cash", period: "annual" }, () => fetchFundamentals(listing.symbol, "cash", "annual"), now)),
    settled(loadStatementsThrough(db, listing.symbol, { statement: "income", period: "quarter" }, () => fetchFundamentals(listing.symbol, "income", "quarter"), now)),
    settled(loadDividendsThrough(db, listing.symbol, () => fetchDividendHistory(listing.symbol), null, now)),
    settled(loadMetricsThrough(db, listing.symbol, () => fetchMetrics(listing.symbol), now)),
    settled(storedPrice(db, listing.symbol)),
    opts.reviewId ? settled(getReview(db, listing.listingKey, opts.reviewId)) : settled(getLatestReview(db, listing.listingKey)),
    settled(listAnalysis(db, listing.listingKey, { limit: opts.analysisLimit ?? 1 })),
  ])
  if (opts.reviewId && review === null) {
    const exists = await getReview(db, listing.listingKey, opts.reviewId)
    if (!exists) throw new DividendResearchError("review_not_found", `Unknown review ${opts.reviewId}`, 404)
  }
  const storedDividends = await settled(db.select().from(dividendsTable).where(eq(dividendsTable.symbol, listing.symbol))) ?? []
  const observations = storedDividends.map(dividendObservation)
  const fetchedAt = [income ?? [], balance ?? [], cash ?? [], quarterlyIncome ?? []].flat().map((r) => r.fetchedAt).sort((a, b) => b.getTime() - a.getTime())[0] ?? null
  return { income: income ?? [], balance: balance ?? [], cash: cash ?? [], quarterlyIncome: quarterlyIncome ?? [],
    dividends: storedDividends, dividendObservations: observations, metrics, prices,
    review: review ?? null, analysisCount: analysis?.items.length ?? 0, fetchedAt } satisfies LoadedResearch
}

function latestPrice(loaded: LoadedResearch): Fact | undefined {
  const p = loaded.prices
  if (!p || !p.dates.length || !p.closes.length) return undefined
  const date = p.dates[p.dates.length - 1], close = p.closes[p.closes.length - 1]
  if (!isoDate(date) || !finite(close) || close <= 0) return undefined
  return { value: close, currency: p.currency, basis: "market", periodEnd: date, knownAt: `${date}T23:59:59.999Z`,
    source: "price_bars", coverageComplete: true, shareBasis: null, shareAsOf: null, shareComparable: false }
}
function annualObservations(rows: StoredRow[], asOf: string, keys: string[]): AnnualObservation[] {
  return rows.filter((r) => r.fiscalPeriod === null || r.fiscalPeriod === "FY").map((r) => {
    const year = r.fiscalYear ?? (r.periodEnd ? Number(r.periodEnd.slice(0, 4)) : null)
    return { year: year !== null && Number.isInteger(year) ? year : null, periodEnd: r.periodEnd ?? "",
      value: numeric(r.payload, keys), currency: text(r.payload.reported_currency ?? r.payload.currency), basis: "annual",
      complete: true, source: r.provider, knownAt: isoDate(r.payload.accepted_date ?? r.payload.filing_date), shareAsOf: null, shareComparable: false }
  }).filter((r) => isoDate(r.periodEnd) && r.periodEnd <= asOf)
}
function chartFromDataset(dataset: ReturnType<typeof buildFinancialTrendDatasets>[number]): S["DividendChart"] {
  return { id: dataset.id, title: dataset.id, unit: dataset.series[0]?.unit ?? "money",
    categories: dataset.years.map(String), series: dataset.series.map((s) => ({ key: s.key, label: s.key, unit: s.unit, data: s.points.map((p) => p.value) })),
    note: dataset.status === "available" ? null : dataset.status }
}
function dividendChart(rows: ReturnType<typeof buildDividendYearSeries>): S["DividendChart"] | null {
  if (!rows.length) return null
  return { id: "dividends", title: "dividends", unit: "money", categories: rows.map((r) => r.period.key),
    series: [{ key: "regularPaid", label: "regularPaid", unit: "money", data: rows.map((r) => r.paid.regular) }],
    note: rows.every((r) => r.complete) ? null : "incomplete_coverage" }
}
function reviewSections(row: typeof reviews.$inferSelect): Review["sections"] {
  const raw = row.sections as Record<string, unknown>
  const out: NonNullable<Review["sections"]> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue
    const v = value as Row
    out[key] = { en: text(v.en), pl: text(v.pl), sourceUrl: text(v.sourceUrl) }
  }
  return out
}
function toReview(row: typeof reviews.$inferSelect): Review {
  const frozen = row.frozenInputs as Row
  const basis = frozen.basis === "TTM" || frozen.basis === "forward" ? frozen.basis : undefined
  return { id: row.reviewId, date: row.reviewedAt.toISOString().slice(0, 10), author: row.author,
    methodology: row.methodologyVersion, basis, methodologyVersion: row.methodologyVersion, sections: reviewSections(row) }
}
function sectionStatuses(loaded: LoadedResearch, listing: DividendListing, datasets: ReturnType<typeof buildFinancialTrendDatasets>, dividendRows: ReturnType<typeof buildDividendYearSeries>, review: Review | null): Card["sections"] {
  const nonEquity = ["bond", "corp_bond", "crypto"].includes(listing.assetType)
  const keys = ["snapshot", "what-changed", "financial-overview", "company-profile", "dividend-policy", "recent-quarter", "investment-thesis", "risks", "valuation", "conclusion", "all-analysis"]
  if (nonEquity) return keys.map((key) => ({ key, status: "not_applicable" as const }))
  const hasStatements = datasets.some((d) => d.series.some((s) => s.points.some((p) => p.value !== null)))
  const hasDividends = loaded.dividends.length > 0
  const hasQuarter = loaded.quarterlyIncome.length > 0
  const hasPrice = Boolean(latestPrice(loaded))
  const section = (key: string): "available" | "partial" | "unavailable" | null => {
    const value = review?.sections?.[key]
    return value?.en || value?.pl ? "available" : null
  }
  const status = (key: string): "available" | "partial" | "unavailable" | "not_applicable" => {
    if (key === "snapshot") return hasPrice && loaded.metrics ? "available" : hasPrice || loaded.metrics ? "partial" : "unavailable"
    if (key === "what-changed") return loaded.analysisCount > 0 ? "available" : "unavailable"
    if (key === "financial-overview") return hasStatements ? "available" : "unavailable"
    if (key === "company-profile") return listing.name ? "available" : "unavailable"
    if (key === "dividend-policy") return hasDividends ? (dividendRows.every((r) => r.complete) ? "available" : "partial") : "not_applicable"
    if (key === "recent-quarter") return hasQuarter ? "available" : "unavailable"
    if (key === "all-analysis") return loaded.analysisCount > 0 ? "available" : "unavailable"
    return section(key) ?? (key === "valuation" && loaded.metrics ? "partial" : "unavailable")
  }
  return keys.map((key) => ({ key, status: status(key) }))
}
function keyFigure(label: string, value: number | null, unit: "ratio" | "percent" | "currency_per_share" | "percentage_points" | null): S["DividendKeyFigure"] {
  return { label, value, unit, status: value === null ? "unavailable" : "available" }
}
function qualityScore(loaded: LoadedResearch, dpsCagr: number | null): S["DividendValuationEvidence"]["qualityScore"] {
  const m = loaded.metrics
  const quality = calculateQualityBreakdown({ fcfPayout: numeric(m, ["fcfPayout", "freeCashFlowPayout"]),
    dpsCagr, roce: numeric(m, ["roce", "returnOnCapitalEmployed"]), leverage: numeric(m, ["leverage", "netDebtToEbitda"]),
    noCut: numeric(m, ["noCutYears", "dividendGrowthStreak"]) }, true)
  if (quality.value === null) return null
  const components = quality.components.filter((c) => c.score !== null).map((c) => ({ label: c.key, value: c.score! }))
  return components.length ? { overall: quality.value, components } : null
}

export async function assembleDividendResearch(db: DB, routeSymbol: string, opts: { years?: YearRange; reviewId?: string | null; now?: Date } = {}): Promise<Card> {
  const now = opts.now ?? new Date(), years: YearRange = opts.years ?? 5
  if (typeof years !== "number" || ![5, 10, 15, 20].includes(years)) throw new DividendResearchError("invalid_years", "years must be one of 5,10,15,20")
  const listing = await resolveDividendListing(db, routeSymbol)
  if (!listing) throw new DividendResearchError("not_found", `Unknown symbol ${routeSymbol.toUpperCase()}`, 404)
  const loaded = await loadResearch(db, listing, { now, reviewId: opts.reviewId })
  const asOf = now.toISOString().slice(0, 10)
  const datasets = buildFinancialTrendDatasets({ income: loaded.income, balance: loaded.balance, cash: loaded.cash }, { asOf, range: years })
  const dividendRows = buildDividendYearSeries(loaded.dividendObservations, { asOf })
  const review = loaded.review ? toReview(loaded.review) : null
  const price = latestPrice(loaded)
  const providerCurrency = text(loaded.metrics?.currency) ?? loaded.dividends.find((d) => d.currency)?.currency ?? price?.currency ?? null
  const currency = await resolveCurrency(db, listing.routeSymbol, providerCurrency, listing.exchange)
  const annualDps = annualRegularDps(dividendRows)
  const annualRevenue = annualObservations(loaded.income, asOf, ["total_revenue", "operating_revenue", "revenue"])
  const annualEps = annualObservations(loaded.income, asOf, ["diluted_earnings_per_share"])
  const dpsCagr = calculateDividendMetrics({
    asOf, price, annualDps, annualRevenue, annualEps, splits: [], splitsComplete: true,
    financial: {}, yieldHistory: [], commonEquity: ["stock", "etf", "fund"].includes(listing.assetType),
  }).dpsCagr.value
  const pe = numeric(loaded.metrics, ["pe", "peRatio", "priceToEarnings"])
  const forwardPe = numeric(loaded.metrics, ["forwardPe", "forwardPE"])
  const priceFcf = numeric(loaded.metrics, ["priceFcf", "priceToFreeCashFlow"])
  const chowder = numeric(loaded.metrics, ["chowder"])
  const quality = qualityScore(loaded, dpsCagr)
  const frozen = loaded.review ? (loaded.review.frozenInputs as Row) : null
  const frozenValues = frozen?.values && typeof frozen.values === "object" && !Array.isArray(frozen.values) ? frozen.values as Row : {}
  const valuation: S["DividendValuationEvidence"] = {
    analystFairValue: loaded.review?.fairValue === null || loaded.review?.fairValue === undefined ? null : Number(loaded.review.fairValue),
    price: price?.value ?? null, currency: currency.currency, pe, forwardPe, priceFcf, chowder,
    conclusion: text(frozenValues.conclusion), safetyRating: loaded.review?.safetyRating ?? null,
    safetyExplanation: text(frozenValues.safetyExplanation), qualityScore: quality,
  }
  const coverage = datasets[0]?.years.length ? datasets[0] : null
  const incomplete = coverage?.missingYears[0] ?? null
  const provenance = {
    sourceUrl: loaded.review?.sources?.[0]?.url ? String((loaded.review.sources[0] as Row).url) : null,
    sourceLabel: loaded.review?.author ?? (loaded.metrics ? "stored_market_data" : null),
    methodologyVersion: DIVIDEND_METHODOLOGY,
    asOf: loaded.fetchedAt?.toISOString() ?? now.toISOString(),
    fetchedAt: loaded.fetchedAt?.toISOString() ?? now.toISOString(),
    reviewedAt: loaded.review?.reviewedAt.toISOString() ?? null,
  }
  const card: Card = {
    symbol: listing.routeSymbol, listing: listing.listingKey, synthetic: false,
    sections: sectionStatuses(loaded, listing, datasets, dividendRows, review), review: review ?? undefined,
    coverage: { period: loaded.income.length ? "FY" : null, currency: currency.currency, currencySource: currency.currencySource,
      fxAsOf: null, fromYear: coverage?.years[0] ?? null, toYear: coverage?.years.at(-1) ?? null, incompleteYear: incomplete },
    keyFigures: [keyFigure("P/E", pe, "ratio"), keyFigure("Forward P/E", forwardPe, "ratio"),
      keyFigure("Price/FCF", priceFcf, "ratio"), keyFigure("Chowder", chowder, "percentage_points")],
    charts: [...datasets.slice(0, 3).map(chartFromDataset), ...(dividendChart(dividendRows) ? [dividendChart(dividendRows)!] : [])],
    valuation, provenance,
  }
  return card
}

function toAnalysisItem(row: typeof analysisEntries.$inferSelect): AnalysisItem & Row {
  return { id: row.entryId, date: row.publishedAt.toISOString().slice(0, 10), kind: row.kind as AnalysisKind,
    title: row.titleEn, titlePl: row.titlePl, summaryEn: row.summaryEn, summaryPl: row.summaryPl,
    sourceUrl: row.sourceUrl, reviewVersion: row.reviewId }
}
export async function getDividendResearchAnalysis(db: DB, routeSymbol: string, opts: { kind?: AnalysisKind; cursor?: string; limit?: number } = {}) {
  const listing = await resolveDividendListing(db, routeSymbol)
  if (!listing) throw new DividendResearchError("not_found", `Unknown symbol ${routeSymbol.toUpperCase()}`, 404)
  try {
    const page = await listAnalysis(db, listing.listingKey, opts)
    return { items: page.items.map(toAnalysisItem), nextCursor: page.nextCursor, total: null as number | null }
  } catch (e) {
    if (e instanceof ReviewBundleError) throw new DividendResearchError(e.code, e.message)
    throw e
  }
}

const presetSchema = z.object({ source: z.enum(["historical", "consensus", "custom"]), label: z.string().nullish(),
  min: z.number().positive().max(1000).nullish(), max: z.number().positive().max(1000).nullish(), asOf: z.iso.datetime().nullish() })
const forecastSchema = z.object({ year: z.number().int(), source: z.enum(["actual", "analyst", "model", "user-override"]),
  revenue: z.number().nullish(), netIncome: z.number().nullish(), eps: z.number().nullish(), margin: z.number().nullish() })
const requestSchema = z.object({ model: z.enum(["dcf", "ddm", "earnings", "pe", "ps"]), basis: z.enum(["TTM", "forward", "revenue"]),
  scenario: z.enum(["optimistic", "base", "pessimistic"]), perShareBaseline: z.number().positive().max(1e19).optional(),
  horizon: z.number().int().min(1).max(30).optional(), stageGrowth: z.number().gt(-100).max(100).optional(),
  discountRate: z.number().positive().max(100).optional(), terminalMode: z.enum(["multiple", "growth"]).optional(),
  terminalMultiple: z.number().positive().max(1000).nullish(), terminalGrowth: z.number().gt(-100).max(20).nullish(),
  presets: z.array(presetSchema).max(20).optional(), forecast: z.array(forecastSchema).max(30).optional() }).strict()

export async function calculateDividendValuation(db: DB, routeSymbol: string, raw: unknown, now = new Date()) {
  const listing = await resolveDividendListing(db, routeSymbol)
  if (!listing) throw new DividendResearchError("not_found", `Unknown symbol ${routeSymbol.toUpperCase()}`, 404)
  const parsed = requestSchema.safeParse(raw)
  if (!parsed.success) throw new DividendResearchError("invalid_scenario", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "), 422)
  const body = parsed.data, asOf = now.toISOString()
  if (body.perShareBaseline === undefined) throw new DividendResearchError("missing_baseline", "perShareBaseline is required", 422)
  if (body.discountRate === undefined) throw new DividendResearchError("missing_discount_rate", "discountRate is required", 422)
  const review = await getLatestReview(db, listing.listingKey)
  const shareBasis = text((review?.frozenInputs as Row | undefined)?.shareBasis)
  if (!shareBasis) throw new DividendResearchError("unknown_share_basis", "A stored review must declare the share basis", 422)
  const shareAsOf = isoDate((review?.frozenInputs as Row | undefined)?.asOf) ?? asOf.slice(0, 10)
  const metrics = await settled(loadMetricsThrough(db, listing.symbol, () => fetchMetrics(listing.symbol), now))
  const providerCurrency = text(metrics?.currency) ?? (await settled(loadDividendsThrough(db, listing.symbol, () => fetchDividendHistory(listing.symbol), null, now)))?.find((d) => d.currency)?.currency ?? null
  const currency = (await resolveCurrency(db, listing.routeSymbol, providerCurrency, listing.exchange)).currency
  if (!currency) throw new DividendResearchError("unknown_currency", "Native currency is unknown", 422)
  const prices = await settled(storedPrice(db, listing.symbol))
  const price = prices?.dates.length ? prices.closes[prices.closes.length - 1] : null
  const forecast = (body.forecast ?? []).map((f) => ({ year: f.year, source: f.source, revenue: f.revenue ?? null,
    netIncome: f.netIncome ?? null, eps: f.eps ?? null, margin: f.margin ?? null, salesPerShare: null, dilutedShares: null,
    sourceLabel: "API forecast", sourceUrl: null, asOf, periodEnd: null, currency, shareBasis, shareAsOf }))
  const actualYears = forecast.filter((f) => f.source === "actual").map((f) => f.year)
  const baselineYear = actualYears.length ? Math.max(...actualYears) : now.getUTCFullYear() - 1
  const terminalMode = body.terminalMode ?? (body.terminalGrowth !== null && body.terminalGrowth !== undefined ? "growth" : "multiple")
  const request = { listingKey: listing.listingKey, scenario: body.scenario, basis: body.basis, currency, shareBasis, shareAsOf,
    horizon: body.horizon ?? 5, stageGrowth: body.stageGrowth ?? 0, discountRate: body.discountRate,
    terminalMode, terminalMultiple: body.terminalMultiple ?? null, terminalGrowth: body.terminalGrowth ?? null,
    terminalDiscountRate: null, exitPe: body.model === "ps" ? null : body.terminalMultiple ?? null,
    exitPs: body.model === "ps" ? body.terminalMultiple ?? null : null,
    presets: (body.presets ?? []).map((p) => ({ source: p.source, label: p.label ?? null, min: p.min ?? null, max: p.max ?? null, asOf: p.asOf ?? null })),
    forecast, baselineYear, method: body.model, perShareBaseline: body.perShareBaseline,
    ...(body.model === "dcf" ? { cashFlowBasis: "FCFE" as const } : {}),
    ...(body.model === "ddm" ? { dividendBasis: "custom_dividend" as const } : {}),
    source: { kind: "user" as const, label: "Ephemeral API scenario", url: null, asOf, coverageComplete: false } }
  let result: ReturnType<typeof calculateWorkbench>
  try {
    result = calculateWorkbench(request, { asOf, market: { listingKey: listing.listingKey, price, currency, shareBasis, shareAsOf, asOf } })
  } catch (e) {
    if (e instanceof ValuationInputError) throw new DividendResearchError(e.code, e.message, 422)
    throw e
  }
  const value = result.intrinsicValue
  const out: ValuationResult = {
    model: body.model, scenario: body.scenario, price: result.comparison.price, cagr: result.priceReturn.cagr,
    upside: result.comparison.upside, marginOfSafety: result.comparison.marginOfSafety,
    presentValue: result.presentValueFlows, terminalValue: result.presentValueTerminal, perShare: value, shareCount: null,
    components: [{ label: "PV flows", value: result.presentValueFlows }, { label: "PV terminal", value: result.presentValueTerminal },
      { label: "Per share", value }, { label: "Future price", value: result.futurePrice }],
    errors: [], provenance: { sourceUrl: null, sourceLabel: "Original deterministic model", methodologyVersion: DIVIDEND_METHODOLOGY,
      asOf, fetchedAt: asOf, reviewedAt: review?.reviewedAt.toISOString() ?? null },
  }
  return out
}