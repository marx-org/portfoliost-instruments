import { Hono } from "hono"
import type { Context } from "hono"
import { z } from "zod"
import { openApi } from "hono-zod-openapi"
import { convert } from "@marx-org/contracts/fx"
import { serviceOrUserMiddleware } from "../auth.js"
import { getDb, type DB } from "../db/index.js"
import { fxWindow, latestFxRates } from "../db/fx-rates.js"
import { getPriceBarSeries, backgroundUpsertBars, queryView, unconvertedDatesForWindow, seriesBaseCurrency } from "../services/price-bars.js"
import { resolveCurrency, resolveInstrumentCurrency } from "../services/instrument-currency.js"
import { TRACKED_CURRENCIES } from "../services/fx-import.js"
import { convertSeries, rateTablesByDate } from "../services/fx-convert.js"
import { fetchQuoteByAssetClass } from "../services/quote-dispatch.js"
import { getNewsForTicker, getRecentNews, getNewsStats } from "../services/news.js"
import { loadMetricsThrough, loadStatementsThrough, type StoredRow } from "../services/fundamentals.js"
import { loadDividendsThrough } from "../services/dividends-store.js"
import { deriveDividendMetrics, DERIVED_METRIC_KEYS } from "../services/derived-metrics.js"
import {
  isSavingsBond,
  providerSymbol,
  symbolSuffix,
  venueFreeSymbol,
  cryptoPairFor,
} from "../adapters/symbol.js"
import { registerDividendResearchRoutes } from "./dividend-research.js"
import { getExchangeBySuffix } from "../db/tickerref-queries.js"
import { searchTickerReference } from "../db/tickerref-queries.js"
import { assetTypeForSymbol, normalizeAssetType } from "../db/tickerref-queries.js"
import { fundCategoryReference, FUND_CATEGORY_VENUE } from "../db/tickerref-queries.js"
import {
  fetchProfile,
  fetchQuote,
  fetchMetrics,
  fetchProjections,
  fetchOhlcv,
  fetchFundamentals,
  fetchCalendarEarnings,
  fetchCalendarDividends,
  fetchSearch,
  fetchCryptoSearch,
  fetchBondSearch,
  fetchFundSearch,
  fetchBondProfile,
  fetchCorpBondProfile,
  fetchCryptoProfile,
  fetchBondOhlcv,
  fetchFundCategoryHistory,
  fetchDividendHistory,
  fetchFilings,
  fetchMda,
  fetchInsiderTrading,
} from "../adapters/cachest.js"
import { UpstreamError } from "../adapters/cachest.js"
import {
  toInstrumentDetail,
  toInstrumentProfile,
  toQuote,
  toPriceHistory,
  toInstrumentMetrics,
  toOverviewMetrics,
  toSearchResponse,
  toCryptoSearchResponse,
  toBondSearchResponse,
  toReferenceSearchResponse,
  mergeSearchResults,
  toFundSearchResponse,
  toFundamentals,
  declaredStatementCurrency,
  type FundamentalsProvenance,
  toCalendar,
  toDividends,
  toProjections,
  toCompare,
  toInstrumentType,
  toHistoricalPrice,
  toSeasonality,
  toEpsSurprises,
  toInvestorRelations,
  toIrTranscript,
  toOwnershipData,
  toNewsArticleList,
  str,
  type Row,
  toKeyFacts,
  type KeyFactsContext,
  UNRESOLVED_CURRENCY,
} from "../adapters/translate.js"
import { curatedPairFromQuery } from "../adapters/crypto.js"
import type { OpenstProfile, OpenstQuote, OpenstOhlcvRow, OpenstConsensus } from "../adapters/openst-types.js"
import type { components } from "../generated/api-types.js"
import {
  ErrorResponseSchema,
  InstrumentSearchResponseSchema,
  InstrumentDetailSchema,
  InstrumentProfileSchema,
  QuoteSchema,
  PriceHistorySchema,
  InstrumentMetricsSchema,
  InstrumentOverviewMetricsSchema,
  ResearchCompareSchema,
  PeersResponseSchema,
  OwnershipDataSchema,
  NewsArticleListSchema,
} from "../schemas/instruments.js"

/** Crypto search leg: FMP rows normalized to yfinance pairs, typed "CRYPTO".
 * Additive with the equity/reference legs — a curated base-coin query always
 * suggests its exact pair (BTC → BTC-USD), so typing ETH surfaces ETH-USD
 * even when the upstream search itself degrades (FMP rejects the eth row with
 * a NaN ico_date). Upstream failures are swallowed: crypto is never the sole
 * cause of a 502. */
async function cryptoSearchLeg(q: string): Promise<components["schemas"]["SearchResult"][]> {
  let results: components["schemas"]["SearchResult"][] = []
  try {
    const rows = (await fetchCryptoSearch(q)) ?? []
    results = toCryptoSearchResponse(rows).results ?? []
  } catch {
    /* crypto is additive — fall through to the curated suggestion below */
  }
  const curated = curatedPairFromQuery(q)
  if (curated) {
    const existing = results.find((r) => r.symbol === curated.symbol)
    results = [
      {
        symbol: curated.symbol,
        name: existing?.name ?? curated.name,
        type: "CRYPTO",
        exchange: "CRYPTO",
        countryCode: null,
        source: "CRYPTO",
      },
      ...results.filter((r) => r.symbol !== curated.symbol),
    ]
  }
  return results
}

/** Fund-category search leg (§78): analytic categories from the catalogue
 * snapshot openst serves. A 404 means "no category matches" — never a 502 — and
 * an upstream failure degrades to empty so the reference-table results, which
 * already carry the same rows once the catalogue has synced, still render. */
async function fundSearchLeg(q: string): Promise<components["schemas"]["SearchResult"][]> {
  try {
    const rows = (await fetchFundSearch(venueFreeSymbol(q))) ?? []
    return toFundSearchResponse(rows).results ?? []
  } catch {
    return []
  }
}

/** Bond search leg (D79): savings-bond emissions from the openbb_obligacje
 * catalogue (symbol prefix or name substring), additive with the equity and
 * crypto legs. A venue suffix on the query (ROD1033.WA) is stripped first —
 * the catalogue keys on the bare symbol only (venue-free). A 404 means simply
 * "no bond matches" — never a 502. */
async function bondSearchLeg(q: string): Promise<components["schemas"]["SearchResult"][]> {
  try {
    const rows = (await fetchBondSearch(venueFreeSymbol(q))) ?? []
    return toBondSearchResponse(rows).results ?? []
  } catch {
    return []
  }
}

/** Equity search leg: SEC/equity rows typed "STOCK". A 404 means "not an
 * equity" (e.g. a bond or crypto symbol) — empty, not fatal, so the additive
 * bond/crypto legs still get served. Real upstream failures still surface. */
async function equitySearchLeg(q: string): Promise<components["schemas"]["SearchResult"][]> {
  try {
    const rows = (await fetchSearch(q)) ?? []
    return toSearchResponse(rows).results ?? []
  } catch (e) {
    if (e instanceof UpstreamError && e.status === 404) return []
    throw e
  }
}

const UNAUTHORIZED = {
  description: "Unauthorized",
  content: { "application/json": { schema: ErrorResponseSchema } },
} as const

const BAD_REQUEST = {
  description: "Bad request",
  content: { "application/json": { schema: ErrorResponseSchema } },
} as const

const UPSTREAM_ERROR = {
  description: "Upstream provider error",
  content: { "application/json": { schema: ErrorResponseSchema } },
} as const

function todayRange(days = 365, futureDays = 0): { start: string; end: string } {
  const now = Date.now()
  const start = new Date(now - days * 86400_000)
  const end = new Date(now + futureDays * 86400_000)
  const fmt = (d: Date) => d.toISOString().slice(0, 10)
  return { start: fmt(start), end: fmt(end) }
}

function dateRange(date: string, days = 30): { start: string; end: string } {
  const end = new Date(`${date}T00:00:00Z`)
  const start = new Date(end.getTime() - days * 86400_000)
  const fmt = (d: Date) => d.toISOString().slice(0, 10)
  return { start: fmt(start), end: date }
}

/** §48.2 — currencies the fx_rates table can convert to (tracker set + the
 * implicit EUR base). Anything else is a 400, never a silent no-op. */
const CONVERSION_CURRENCIES = new Set<string>([...TRACKED_CURRENCIES, "EUR"])

function targetCurrencyParam(c: Context): { value: string | null } | { status: 400; message: string } {
  const raw = c.req.query("currency")
  if (!raw) return { value: null }
  const v = raw.trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(v) || !CONVERSION_CURRENCIES.has(v)) {
    return { status: 400, message: `currency not supported: ${raw}` }
  }
  return { value: v }
}

function upstreamErrorResponse(c: any, e: unknown) {
  if (e instanceof UpstreamError) {
    const status = e.status === 404 ? 404 : 502
    return c.json({ error: status === 404 ? "NotFound" : "BadGateway", message: e.message }, status as any)
  }
  return c.json({ error: "BadGateway", message: String(e) }, 502 as any)
}

/**
 * The `ANALIZY::` catalogue row for a fund-category code (`ING01W`), or null.
 *
 * The reference table is the *only* source that knows these symbols: §78 routes
 * their price to `/fund/history/{code}` by the venue column, but a category code
 * is not a GPW listing, so the equity tier 404s for it ("Invalid/delisted
 * ING01W" from all three providers) and the obligacje bond fallback 404s behind
 * it. Probing providers that cannot answer is what made the research page
 * report "upstream 404 for http://cachest.../equity/profile/ING01W".
 */
async function fundCategoryRow(db: DB | null, symbol: string) {
  if (!db) return null
  try {
    return await fundCategoryReference(db, symbol)
  } catch {
    // Reference table unavailable — fall through to the provider cascade, which
    // is the pre-existing behaviour for every symbol.
    return null
  }
}

/**
 * Provider-row shape for a fund category, assembled from the catalogue row.
 *
 * Every field the profile reads is present in `ticker_reference` except the
 * currency, and the currency is not a guess: `fundCategoryQuote` states PLN for
 * the whole universe ("§72.39 asserts PLN on the quotation route") and a fund
 * category has no listed price in any other currency. `asset_type` is passed
 * through so `toInstrumentDetail` takes its D82 branch instead of defaulting to
 * STOCK.
 */
function fundCategoryProfileRow(ref: {
  name: string
  exchange: string
  country: string | null
  assetType: string
}): Record<string, unknown> {
  return {
    name: ref.name,
    exchange: ref.exchange || FUND_CATEGORY_VENUE,
    country: ref.country ?? undefined,
    hq_country: ref.country ?? undefined,
    asset_type: ref.assetType,
    currency: "PLN",
  }
}

/**
 * OHLCV with D79 bond fallback: a savings-bond symbol 404s (or times out —
 * the equity tier spins through three OpenBB providers) the equity history
 * leg, so fall back to the bond-pricing leg (`fixedincome/ohlcv`) for any
 * upstream failure before surfacing the original error.
 */
async function fetchOhlcvWithBondFallback(
  symbol: string,
  start: string,
  end: string,
): Promise<OpenstOhlcvRow[]> {
  // §78 — an analizy.pl fund category has no OHLCV upstream in any tier; its
  // series is the NAV history the price tier already reads, and asking the equity
  // tier for it 404s (`/ohlcv/ING01W`) — which the seasonality panel then printed
  // verbatim. open/high/low are the close: a category publishes one valuation per
  // business day, the same shape `fundCategoryQuote` states for the quote.
  const db = getDb()
  const fundRef = await fundCategoryRow(db, symbol)
  if (fundRef) {
    const bars = (await fetchFundCategoryHistory(symbol, start, end)) ?? []
    return bars.map((bar) => {
      const close = Number(bar.close)
      return { date: String(bar.date), open: close, high: close, low: close, close }
    }) as OpenstOhlcvRow[]
  }
  // Plan §37.2 — an emission's only OHLCV source is the obligacje engine;
  // go straight there instead of paying the equity provider walk first.
  // A miss in the bond engine is surfaced as-is (no equity retry — for a
  // real emission code the equity tier is guaranteed dead weight, §37).
  if (isSavingsBond(symbol)) {
    return (await fetchBondOhlcv(symbol, start, end)) as unknown as OpenstOhlcvRow[]
  }
  try {
    return (await fetchOhlcv(symbol, start, end)) as unknown as OpenstOhlcvRow[]
  } catch (e) {
    if (e instanceof UpstreamError) {
      try {
        return (await fetchBondOhlcv(symbol, start, end)) as unknown as OpenstOhlcvRow[]
      } catch {
        /* not a bond either — fall through to the original error */
      }
    }
    throw e
  }
}

/**
 * Plan §48.4a — the read-through fallback for /history: when the provider
 * leg fails (502 bursts under parallel load) or returns an empty series,
 * serve the local `price_bars_all` instead, so a failed /history never
 * wipes the series the SPA already rendered from the price-bars leg.
 *
 * Close-only rows (OHLC synthesized from close); (symbol,date) duplicates
 * from stooq/overflow overlap are dropped, stooq-first (view ordering).
 */
async function localHistoryRows(
  db: DB,
  symbol: string,
  start: string,
  end: string,
): Promise<OpenstOhlcvRow[]> {
  const rows = await queryView(db, symbol, start, end)
  const seen = new Set<string>()
  const out: OpenstOhlcvRow[] = []
  for (const r of rows) {
    if (seen.has(r.date)) continue
    seen.add(r.date)
    const close = Number(r.close)
    out.push({ date: r.date, open: close, high: close, low: close, close, volume: 0 })
  }
  return out
}

export function createInstrumentsRoutes() {
  const instruments = new Hono()
  // §63.10 — a service token (the scheduled wallets sweep) or a user JWT.
  instruments.use("*", serviceOrUserMiddleware)


  instruments.get(
    "/search",
    openApi({
      tags: ["Instruments"],
      summary: "Search instruments",
      operationId: "searchInstruments",
      responses: {
        200: {
          description: "Search results",
          content: { "application/json": { schema: InstrumentSearchResponseSchema } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const q = (c.req.query("q") ?? c.req.query("query") ?? "").trim()
      if (!q) return c.json({ count: 0, results: [] } satisfies components["schemas"]["InstrumentSearchResponse"])

      // Primary source: local ticker reference table (synced from
      // adanos/free-ticker-database). Falls back to the provider tier when
      // the table is empty or unavailable (e.g. pre-seed environments). The
      // crypto leg runs alongside whichever tier answers (additive — equity
      // "btc" already returns BTCS Inc., so crypto must not be last-only).
      try {
        const rows = await searchTickerReference(getDb(), q)
        if (rows.length > 0) {
          return c.json(
            // Crypto leg first so the curated exact-pair suggestion
            // (BTC-USD when typing "btc") is never occluded by the reference
            // tier's name-match flood under the 50-result cap. The reference
            // rows therefore come before the broad provider catalogue leg: an
            // exact ticker such as KO must remain visible even when a fund-name
            // search returns fifty "Kor..." matches ahead of it.
            mergeSearchResults(
              await cryptoSearchLeg(q),
              await bondSearchLeg(q),
              toReferenceSearchResponse(rows).results ?? [],
              await fundSearchLeg(q),
            ),
          )
        }
      } catch {
        /* reference table unavailable — use the provider tier */
      }

      try {
        const [eqRows, cryptoRows, bondRows, fundRows] = await Promise.all([
          equitySearchLeg(q),
          cryptoSearchLeg(q),
          bondSearchLeg(q),
          fundSearchLeg(q),
        ])
        return c.json(mergeSearchResults(cryptoRows, bondRows, eqRows, fundRows))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol",
    openApi({
      tags: ["Instruments"],
      summary: "Get instrument detail",
      operationId: "getInstrumentDetail",
      responses: {
        200: {
          description: "Instrument detail",
          content: { "application/json": { schema: InstrumentDetailSchema } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const routeSymbol = c.req.param("symbol").toUpperCase()
      const symbol = providerSymbol(routeSymbol)
      if (isSavingsBond(symbol)) {
        // Plan §37.2 — savings-bond emissions have no equity profile; go
        // straight to the obligacje bond profile (no equity 404 round-trip).
        try {
          const bondProfile = (await fetchBondProfile(symbol)) as OpenstProfile
          const resolution = await resolveCurrency(getDb(), routeSymbol, bondProfile.currency)
          return c.json(toInstrumentDetail(symbol, bondProfile, resolution))
        } catch (e) {
          return upstreamErrorResponse(c, e)
        }
      }
      // §78 — an analizy.pl fund category is priced from its own tier and has no
      // provider profile at all, so answer it from the catalogue row instead of
      // walking the equity tier into a 404. This route feeds the add-position
      // dialog's currency pre-fill, which otherwise starts empty for a fund.
      const fundRef = await fundCategoryRow(getDb(), symbol)
      if (fundRef) {
        const resolution = await resolveCurrency(getDb(), routeSymbol, "PLN")
        return c.json(
          toInstrumentDetail(symbol, fundCategoryProfileRow(fundRef) as OpenstProfile, resolution),
        )
      }
      try {
        const profile = (await fetchProfile(symbol)) as OpenstProfile
        const resolution = await resolveCurrency(getDb(), routeSymbol, profile.currency)
        return c.json(toInstrumentDetail(symbol, profile, resolution))
      } catch (e) {
        // D79 — savings-bond emissions (ROD0938, EDO0936, …) have no equity
        // profile: a bond symbol either 404s the equity tier (no match, fast)
        // or — because the equity fallback spins through three OpenBB
        // providers — times out cachest's fetch window (502/504). Try the
        // bond catalogue before surfacing the upstream error either way.
        if (e instanceof UpstreamError) {
          try {
            const bondProfile = (await fetchBondProfile(symbol)) as OpenstProfile
            const resolution = await resolveCurrency(getDb(), routeSymbol, bondProfile.currency)
            return c.json(toInstrumentDetail(symbol, bondProfile, resolution))
          } catch {
            /* not a bond either — fall through to the original error */
          }
        }
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/profile",
    openApi({
      tags: ["Instruments"],
      summary: "Get instrument profile",
      operationId: "getInstrumentProfile",
      responses: {
        200: {
          description: "Instrument profile",
          content: { "application/json": { schema: InstrumentProfileSchema } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const routeSymbol = c.req.param("symbol").toUpperCase()
      const symbol = providerSymbol(routeSymbol)
      // §86.8 — resolve the asset class from the local reference *first*, then
      // fetch the provider profile that matches it. The old order probed the
      // equity tier for every symbol that was not a savings bond, so a Catalyst
      // bond paid a three-provider equity walk on every lookup and then 502'd,
      // because /corp-bond/profile was never reached at all.
      //
      // `assetTypeForSymbol` returning null means the reference does not know
      // the symbol — no sync has run — which is not evidence that it is an
      // equity, so that case keeps the old cascade below rather than being
      // forced to "stock".
      const db = getDb()
      let assetType: ReturnType<typeof normalizeAssetType> | null = null
      if (db) {
        try {
          const raw = await assetTypeForSymbol(db, symbol)
          assetType = raw === null ? null : normalizeAssetType(raw)
        } catch {
          assetType = null
        }
      }

      if (isSavingsBond(symbol)) {
        // Plan §37.2 — the obligacje bond profile is the only profile source
        // for an emission; never probe the equity tier for it.
        try {
          const bondProfile = (await fetchBondProfile(symbol)) as OpenstProfile
          const resolution = await resolveCurrency(getDb(), routeSymbol, bondProfile.currency)
          return c.json(toInstrumentProfile(symbol, bondProfile, resolution, { kind: "bond" }))
        } catch (e) {
          return upstreamErrorResponse(c, e)
        }
      }

      // §78 — an analizy.pl fund category (`ING01W`) is priced from its own tier
      // and has no provider profile in any of them: the equity walk 404s
      // ("Invalid/delisted ING01W" from yfinance, biznesradar and intrinio) and
      // the obligacje fallback 404s behind it, so the page used to answer 404
      // with the cachest URL as its message while its quote and NAV chart were
      // both working. The catalogue row is the profile; nothing is fetched.
      //
      // Gated on `assetType === "fund"` as well as the venue so this cannot
      // shadow a `.TFI` fund, which keeps the equity profile path (biznesradar
      // serves those) — the same distinction quote-dispatch makes at :145.
      if (assetType === "fund") {
        const fundRef = await fundCategoryRow(db, symbol)
        if (fundRef) {
          const resolution = await resolveCurrency(getDb(), routeSymbol, "PLN")
          const out = toInstrumentProfile(
            symbol,
            fundCategoryProfileRow(fundRef) as OpenstProfile,
            resolution,
            // §86 — the listing key is what carries the category code; nothing
            // upstream ever sends it.
            { kind: "fund", listingKey: fundRef.listingKey },
          )
          out.assetType = toInstrumentType(fundRef.assetType)
          if (!out.isin) out.isin = fundRef.isin
          if (!out.countryCode) out.countryCode = fundRef.countryCode
          return c.json(out)
        }
      }

      // One dispatch, copied from services/quote-dispatch.ts:106 rather than
      // invented — two dispatchers reading the same column is cheap, a third
      // ordering convention is not.
      if (assetType === "corp_bond" || assetType === "crypto") {
        try {
          const providerRow =
            assetType === "corp_bond"
              ? ((await fetchCorpBondProfile(symbol)) as OpenstProfile)
              : ((await fetchCryptoProfile(cryptoPairFor(symbol))) as OpenstProfile)
          // Crypto profile metadata comes from the optional provider search
          // leg. Local compose has no FMP key, so that leg can legitimately
          // return only quote-derived fields. The reference row is still an
          // authoritative local identity for the pair; fill only provider
          // gaps so a real provider name/supply continues to win.
          const cryptoReference =
            assetType === "crypto" && db
              ? (await searchTickerReference(db, symbol, 50)).find(
                  (r) =>
                    r.ticker.toUpperCase() === symbol.toUpperCase() ||
                    r.ticker.toUpperCase() === cryptoPairFor(symbol).toUpperCase(),
                )
              : undefined
          const row = cryptoReference && assetType === "crypto"
            ? {
                ...providerRow,
                name: providerRow.name ?? cryptoReference.name,
                exchange: providerRow.exchange ?? cryptoReference.exchange,
              }
            : providerRow
          const resolution = await resolveCurrency(getDb(), routeSymbol, row.currency)
          return c.json(
            toInstrumentProfile(symbol, row, resolution, { kind: assetType }),
          )
        } catch (e) {
          return upstreamErrorResponse(c, e)
        }
      }

      try {
        const profile = (await fetchProfile(symbol)) as OpenstProfile
        const resolution = await resolveCurrency(getDb(), routeSymbol, profile.currency)
        const out: ReturnType<typeof toInstrumentProfile> = toInstrumentProfile(
          symbol,
          profile,
          resolution,
          // §86.7 — an equity's key facts are recomputed after the reference
          // fill below; passing the kind here would only produce a stale
          // sector-less card.
          assetType === "stock" ? { kind: "stock" } : undefined,
        )
        // Fill identity gaps (ISIN, sector, country, exchange) from the
        // local reference table when the provider profile lacks them.
        let keyFacts: KeyFactsContext = {}
        try {
          const suffix = symbolSuffix(routeSymbol)
          const venueExchange = suffix ? await getExchangeBySuffix(getDb(), suffix) : null
          const [ref] = await searchTickerReference(getDb(), symbol, 1, venueExchange)
          const baseTicker = symbol.split(".")[0]
          // §86.8 — the comparison also accepts the venue-qualified spelling.
          // `baseTicker` alone can never match a dotted listing such as
          // `NNEP65.TFI`, so a TFI fund was silently excluded from the whole
          // identity block — and from its fund key facts. The extra clause is an
          // exact comparison against the symbol the lookup was actually made
          // with, so it can only add matches for symbols that contain a dot and
          // today get no enrichment at all.
          if (ref && (ref.ticker === baseTicker || ref.ticker === symbol)) {
            out.name = out.name ?? ref.name
            // §61.8 — asset class for the shared identity block, from the same
            // reference row and under the same guard as countryCode.
            out.assetType = toInstrumentType(ref.assetType)
            out.isin = ref.isin ?? out.isin ?? null
            out.country = out.country ?? ref.country
            out.countryCode = out.countryCode ?? ref.countryCode
            // "YHD" is Yahoo's placeholder for delisted/unknown exchanges —
            // the reference table is more trustworthy there.
            const exchangePlaceholder = !out.exchange || out.exchange === "YHD"
            out.exchange = exchangePlaceholder && ref.exchange ? ref.exchange : out.exchange
            out.finnhubIndustry = out.finnhubIndustry ?? ref.stockSector ?? ref.etfCategory
            out.gicsSector = out.gicsSector ?? ref.stockSector
            keyFacts = {
              // The reference row is the only source for the ETF category and
              // the fund listing key — the provider never sends either (§86.7).
              kind:
                assetType ??
                (normalizeAssetType(ref.assetType) === "stock"
                  ? null
                  : normalizeAssetType(ref.assetType)),
              etfCategory: ref.etfCategory,
              listingKey: ref.listingKey,
            }
          }
        } catch {
          /* reference table unavailable — provider profile is enough */
        }
        // §86.7 — authoritative key facts: computed here, after the fill, so the
        // equity kind sees the sector the reference table just supplied.
        out.keyFacts = toKeyFacts(profile as Row, out, keyFacts)
        return c.json(out)
      } catch (e) {
        if (e instanceof UpstreamError) {
          try {
            const bondProfile = (await fetchBondProfile(symbol)) as OpenstProfile
            const resolution = await resolveCurrency(getDb(), routeSymbol, bondProfile.currency)
            const out = toInstrumentProfile(symbol, bondProfile, resolution, { kind: "bond" })
            return c.json(out)
          } catch {
            /* not a bond either — fall through to the original error */
          }
        }
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/metrics",
    openApi({
      tags: ["Instruments"],
      summary: "Get instrument metrics",
      operationId: "getInstrumentMetrics",
      responses: {
        200: {
          description: "Instrument metrics",
          content: { "application/json": { schema: InstrumentMetricsSchema } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      if (isSavingsBond(symbol)) {
        // Plan §37.2 — fundamental metrics don't exist for a savings-bond
        // emission; answer without probing the equity tier (the 7-provider
        // walk behind every probe was the load that OOMed openst §37).
        return c.json({ error: "NotFound", message: "Not applicable for savings bonds" }, 404)
      }
      try {
        // #51 — the metrics snapshot is stored too, on a 1-day window: the ratios
        // are price-derived, so they are wrong within a trading day. An absent
        // snapshot keeps answering 404, which is what the upstream 404 became —
        // unless #83 can derive the dividend fields from the persisted stores.
        const metrics = await loadMetricsThrough(getDb(), symbol, () => fetchMetrics(symbol))
        if (metrics === null) {
          // #83 — the provider tier 404s for symbols none of its providers cover
          // (GPW funds/ETFs), and answering 404 hides the SPA's ENTIRE Key
          // Statistics card. Before it does, derive Div Yield + DPS from the
          // stored dividends + price bars. A provider row always wins — this
          // runs only on a miss — nothing is written to the metrics store (the
          // peers/compare sweep must never see synthetic rows), and the
          // consensus leg is skipped: a derived row has no projections.
          const derived = await deriveDividendMetrics(getDb(), symbol)
          if (derived.ok) {
            const m = derived.metrics
            console.info(
              `[metrics] ${symbol}: derived dividend stats from stored data — dps ${m.dividendPerShare} ${m.currency}, ` +
                `yield ${m.dividendYield}%, ${m.rowCount} row(s), price ${m.priceDate}`,
            )
            // `derived` is a reserved key inside the loose `metrics.metric`
            // record: provenance without a contract change (#83).
            const synthetic: Row = {
              dividend_per_share: m.dividendPerShare,
              dividend_yield: m.dividendYield,
              derived: [...DERIVED_METRIC_KEYS],
            }
            return c.json(toInstrumentMetrics(symbol, synthetic))
          }
          console.info(`[metrics] ${symbol}: no provider metrics; derivation refused (${derived.reason})`)
          return c.json({ error: "NotFound", message: `No metrics for ${symbol}` }, 404)
        }
        let consensus: OpenstConsensus | undefined
        try {
          consensus = (await fetchProjections(symbol)) as OpenstConsensus
        } catch {
          consensus = undefined
        }
        return c.json(toInstrumentMetrics(symbol, metrics, consensus))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/overview-metrics",
    openApi({
      tags: ["Instruments"],
      summary: "Get overview metrics",
      operationId: "getInstrumentOverviewMetrics",
      responses: {
        200: {
          description: "Overview metrics",
          content: { "application/json": { schema: InstrumentOverviewMetricsSchema } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      if (isSavingsBond(symbol)) {
        // Plan §37.2 — same as /metrics: no equity probe for an emission.
        return c.json({ error: "NotFound", message: "Not applicable for savings bonds" }, 404)
      }
      try {
        const metrics =
          (await loadMetricsThrough(getDb(), symbol, () => fetchMetrics(symbol))) ?? ({} as Row)
        let profile: OpenstProfile | undefined
        try {
          profile = (await fetchProfile(symbol)) as OpenstProfile
        } catch {
          profile = undefined
        }
        return c.json(toOverviewMetrics(symbol, metrics, profile))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/quote",
    openApi({
      tags: ["Instruments"],
      summary: "Get quote",
      operationId: "getQuote",
      responses: {
        200: {
          description: "Quote",
          content: { "application/json": { schema: QuoteSchema } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const routeSymbol = c.req.param("symbol").toUpperCase()
      const symbol = providerSymbol(routeSymbol)
      try {
        // 34 — dispatch by ticker_reference.asset_type: bond → fixedincome
        // quote, crypto → crypto quote (pair-normalized), everything else
        // (incl. corp_bond/fund, verified in 34.1) stays on the equity quote.
        const q = (await fetchQuoteByAssetClass(getDb(), routeSymbol)) as OpenstQuote
        const resolution = await resolveCurrency(getDb(), routeSymbol, q.currency)
        return c.json(toQuote({ symbol, ...q }, resolution))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/history",
    openApi({
      tags: ["Instruments"],
      summary: "Get price history",
      operationId: "getHistory",
      responses: {
        200: {
          description: "Price history",
          content: { "application/json": { schema: PriceHistorySchema } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      const resolutionParam = c.req.query("resolution") === "monthly" ? "monthly" : "daily"
      const compareParam = c.req.query("compare")
      const target = targetCurrencyParam(c)
      if ("status" in target) {
        return c.json({ error: "BadRequest", message: target.message }, 400)
      }
      // §48.2 / plan §56.3 — conversion needs a known base; an unresolvable
      // base currency (a multi-exchange ticker collision that the resolver
      // leaves silent per §47) is a 400, never a silently unconverted series.
      // The price-bars leg already guards; this is the /history leg of
      // PriceChart, which previously returned 200 with currency:null + USD
      // closes while the title selector still read the chosen display ccy.
      // §102 — the base is the provider-declared series currency first, so a
      // cross-listing whose local guess is silent-but-wrong still converts.
      if (target.value && !(await seriesBaseCurrency(getDb(), c.req.param("symbol").toUpperCase())).currency) {
        return c.json({ error: "BadRequest", message: "base currency unknown; cannot convert" }, 400)
      }
      try {
        // Serve deep history so client-side timeframe slicing (3Y/5Y/10Y/MAX)
        // has data: 11 years of daily bars, 20 years of monthly bars.
        const { start, end } = resolutionParam === "monthly" ? todayRange(7300) : todayRange(4018)
        const systemSymbol = c.req.param("symbol").toUpperCase()
        // Plan §48.4a — provider leg first; on upstream failure OR an empty
        // series, fall back to the local read-through cache (price_bars_all)
        // so a 502 burst never wipes the chart the SPA already rendered.
        let rows: OpenstOhlcvRow[] | null = null
        let providerError: unknown = null
        try {
          rows = await fetchOhlcvWithBondFallback(symbol, start, end)
        } catch (e) {
          providerError = e
        }
        let fromLocal = false
        if (!rows || rows.length === 0) {
          const db = getDb()
          if (db) {
            const local = await localHistoryRows(db, systemSymbol, start, end)
            if (local.length > 0) {
              rows = local
              fromLocal = true
            }
          }
        }
        if (rows === null) {
          // No local data: old semantics — the original upstream error
          // (404/502), or an empty 200 when the provider simply had no data.
          if (providerError !== null) throw providerError
          rows = []
        }
        // H4: background write-through — accumulates price_bars organically
        // (provider rows only; local rows are already in the view).
        if (!fromLocal) backgroundUpsertBars(getDb(), systemSymbol, rows)
// §36 — the series is denominated in the instrument's trading currency.
        // §47.4 — no USD guess: the resolution may legitimately be null, which
        // is reported via currencySource "unknown".
        // §102 — the provider's declared currency outranks the venue guess for
        // the series label; the local resolver is the fallback when it is silent.
        const resolution = await seriesBaseCurrency(getDb(), c.req.param("symbol"))
        const base = toPriceHistory(rows, resolutionParam, resolution.currency, resolution.currencySource)

        // §48.2 — server-side conversion to ?currency=: one fx_rates window
        // read, D27 crossRate per dated table. Bars without a rate row stay
        // in the base currency (floor semantics, no carry-forward).
        let history = base
        let fxFrom: string | null = null
        // §72.10 — the dates §72.17 DROPPED, so a caller can tell a short series
        // from a truncated one instead of inferring it. `fxFrom` alone cannot
        // express this: the gaps are scattered as well as prefixed, so the first
        // converted row says nothing about the rest.
        //
        // Absent (not `[]`) when no conversion was asked for, per the contract:
        // "no conversion applied" and "conversion applied, nothing dropped" are
        // different facts and collapsing them would make a caller guess.
        let unconvertedDates: string[] | undefined
        const targetCcy = target.value
        const baseCcy = resolution.currency
        const tables =
          targetCcy && baseCcy && targetCcy !== baseCcy
            ? rateTablesByDate(await fxWindow(getDb(), [baseCcy, targetCcy], start, end))
            : null
        if (tables && targetCcy && baseCcy) {
          const dates = base.timestamps.map((ts) => new Date(ts * 1000).toISOString().slice(0, 10))
          const cc = convertSeries(dates, base.closePrices, baseCcy, targetCcy, tables)
          const ch = convertSeries(dates, base.highPrices, baseCcy, targetCcy, tables)
          const cl = convertSeries(dates, base.lowPrices, baseCcy, targetCcy, tables)
          const co = convertSeries(dates, base.openPrices, baseCcy, targetCcy, tables)
          fxFrom = cc.fxFrom
          unconvertedDates = cc.convertedMask.flatMap((ok, i) => (ok ? [] : [dates[i] as string]))
          // §72.17 — drop the bars that could not be converted, from EVERY
          // parallel array and the timestamps, so the series really is in
          // `targetCcy`. Keeping them (the old floor semantics) meant a base
          // currency number was served under the target's label; see
          // services/fx-convert.ts for the portfolio-total arithmetic it caused.
          const keep = cc.convertedMask
            .map((ok, i) => (ok ? i : -1))
            .filter((i) => i >= 0)
          const pick = (a: readonly number[]): number[] => keep.map((i) => a[i] as number)
          history = {
            ...base,
            timestamps: keep.map((i) => base.timestamps[i] as number),
            closePrices: pick(cc.converted),
            highPrices: pick(ch.converted),
            lowPrices: pick(cl.converted),
            openPrices: pick(co.converted),
            volumes: keep.map((i) => base.volumes[i] as number),
            currency: targetCcy,
          }
        }

        // Benchmarks are liquid ETF proxies fetched over the same window and
        // aligned to the symbol's trading days (carry-forward on gaps).
        const BENCHMARKS: Record<string, { etf: string; name: string }> = {
          spy: { etf: "SPY", name: "S&P 500 (SPY)" },
          qqq: { etf: "QQQ", name: "Invesco QQQ" },
          iwm: { etf: "IWM", name: "iShares Russell 2000" },
        }
        const bench = compareParam && BENCHMARKS[compareParam.toLowerCase()] ? BENCHMARKS[compareParam.toLowerCase()] : null
        let compare: Record<string, unknown> | undefined
        if (bench && resolutionParam === "daily" && (history.timestamps as number[]).length) {
          try {
            // Plan §48.4a — the overlay is deterministic on the compose stack:
            // read the ETF from local price_bars_all first (pricebars-sim
            // seeds SPY/QQQ/IWM); fall back to the live provider only when no
            // local bars exist (e.g. a fresh prod overflow table).
            let benchRows: Array<{ date: string; close: number }> = []
            const db = getDb()
            if (db) {
              const local = await localHistoryRows(db, bench.etf, start, end)
              if (local.length > 0) benchRows = local
            }
            if (benchRows.length === 0) {
              benchRows = (await fetchOhlcv(bench.etf, start, end)) as unknown as Array<{ date: string; close: number }>
            }
            const byDate = new Map(benchRows.map((r) => [r.date, Number(r.close)]))
            let last: number | null = null
            const dates = (history.timestamps as number[]).map((ts) => new Date(ts * 1000).toISOString().slice(0, 10))
            let closePrices = dates.map((date) => {
              const v = byDate.get(date)
              if (v !== undefined && Number.isFinite(v) && v > 0) last = v
              return last ?? 0
            })
            // §48.2 — the overlay shares the selected currency (benchmarks are USD).
            if (tables && targetCcy) {
              closePrices = convertSeries(dates, closePrices, "USD", targetCcy, tables).converted
            }
            compare = { name: bench.name, closePrices, timestamps: history.timestamps, currency: tables && targetCcy ? targetCcy : "USD" }
          } catch {
            compare = undefined
          }
        }
        return c.json({
          ...history,
          symbol,
          baseCurrency: resolution.currency,
          fxFrom,
          ...(unconvertedDates ? { unconvertedDates } : {}),
          ...(compare ? { compare } : {}),
        })
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/price",
    openApi({
      tags: ["Instruments"],
      summary: "Get current price for a symbol",
      operationId: "getSymbolPrice",
      responses: {
        200: {
          description: "Current price",
          content: {
            "application/json": {
              schema: z.object({
                symbol: z.string(),
                price: z.number(),
                currency: z.string().optional(),
                baseCurrency: z.string().nullish(),
                fxFrom: z.string().nullish(),
              }),
            },
          },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      const date = c.req.query("date")
      const target = targetCurrencyParam(c)
      if ("status" in target) {
        return c.json({ error: "BadRequest", message: target.message }, 400)
      }
      try {
        if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          return c.json({ error: "BadRequest", message: "date must be YYYY-MM-DD" }, 400)
        }
        if (date) {
          const { start, end } = dateRange(date)
          const rows = await fetchOhlcvWithBondFallback(symbol, start, end)
          // H4: background write-through
          backgroundUpsertBars(getDb(), c.req.param("symbol").toUpperCase(), rows)
          const last = rows[rows.length - 1]
          if (!last) {
            return c.json({ error: "NotFound", message: `No price found for ${symbol} on or before ${date}` }, 404)
          }
          const baseCcy = await resolveInstrumentCurrency(getDb(), c.req.param("symbol"))
          let price = Number(last.close)
          let currency: string | null = null
          let fxFrom: string | null = null
          // §48.2 — convert against the newest rate table on/before the bar date.
          if (target.value && baseCcy && target.value !== baseCcy) {
            const rates = await latestFxRates(getDb(), [baseCcy, target.value], last.date)
            const table: Record<string, number> = {}
            for (const r of rates) table[r.currency] = Number(r.rate)
            const conv = convert(price, baseCcy, target.value, table)
            if (conv === undefined) {
              return c.json(
                { error: "BadRequest", message: `no FX rate for ${baseCcy} to ${target.value} on or before ${last.date}` },
                400,
              )
            }
            price = conv
            currency = target.value
            fxFrom = rates.map((r) => r.rateDate).sort()[0] ?? null
          }
          return c.json({ symbol, price, currency, baseCurrency: baseCcy, fxFrom, date: last.date })
        }
        // 34 — asset-class-aware dispatch (bond/crypto/equity), same as /quote.
        const routeSymbol = c.req.param("symbol").toUpperCase()
        const q = (await fetchQuoteByAssetClass(getDb(), routeSymbol)) as OpenstQuote
        const resolution = await resolveCurrency(getDb(), routeSymbol, q.currency)
        let price = Number(q.last_price ?? 0)
        let currency = resolution.currency
        let fxFrom: string | null = null
        // §48.2 — convert the live quote against the newest rate table.
        if (target.value && resolution.currency && target.value !== resolution.currency) {
          const today = new Date().toISOString().slice(0, 10)
          const rates = await latestFxRates(getDb(), [resolution.currency, target.value], today)
          const table: Record<string, number> = {}
          for (const r of rates) table[r.currency] = Number(r.rate)
          const conv = convert(price, resolution.currency, target.value, table)
          if (conv === undefined) {
            return c.json(
              { error: "BadRequest", message: `no FX rate for ${resolution.currency} to ${target.value}` },
              400,
            )
          }
          price = conv
          currency = target.value
          fxFrom = rates.map((r) => r.rateDate).sort()[0] ?? null
        }
        return c.json({ symbol, price, currency, baseCurrency: resolution.currency, fxFrom })
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/price-bars",
    openApi({
      tags: ["Instruments"],
      summary: "Daily close-price series over a date range (stooq + overflow)",
      operationId: "getPriceBars",
      parameters: [
        { name: "from", in: "query", required: true, schema: { type: "string", format: "date" } },
        { name: "to", in: "query", required: true, schema: { type: "string", format: "date" } },
        { name: "includePrevious", in: "query", schema: { type: "boolean", default: false }, description: "Include the latest preceding bar when its currency can be resolved" },
        {
          name: "currency",
          in: "query",
          schema: { type: "string" },
          description: "Optional ISO-4217 target currency — closes are converted server-side (plan §48.2)",
        },
        {
          name: "baseCurrency",
          in: "query",
          schema: { type: "string" },
          description:
            "Optional ISO-4217 base currency the CALLER believes the closes are denominated in " +
            "(e.g. wallets' position `instrumentCurrency`). Used only where the local resolver is " +
            "silent — a locally resolved base is never overridden (§47 'never guess'). Without it a " +
            "ticker listed on several venues in different currencies cannot be converted at all, " +
            "which used to 400 and take the caller's whole request with it (§63.10.5).",
        },
      ],
      responses: {
        200: {
          description: "Daily close-price series",
          content: {
            "application/json": {
              schema: z.object({
                symbol: z.string(),
                timeframe: z.string(),
                stale: z.boolean(),
                currency: z.string(),
                baseCurrency: z.string().nullish(),
                fxFrom: z.string().nullish(),
                dates: z.array(z.string()),
                closes: z.array(z.number()),
              }),
            },
          },
        },
        400: BAD_REQUEST,
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = c.req.param("symbol").toUpperCase()
      const from = c.req.query("from")
      const to = c.req.query("to")
      if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        return c.json({ error: "BadRequest", message: "from and to must be YYYY-MM-DD" }, 400)
      }
      const includePreviousParam = c.req.query("includePrevious")
      if (includePreviousParam && !["true", "false"].includes(includePreviousParam)) {
        return c.json({ error: "BadRequest", message: "includePrevious must be true or false" }, 400)
      }
      const target = targetCurrencyParam(c)
      if ("status" in target) {
        return c.json({ error: "BadRequest", message: target.message }, 400)
      }
      // §48.2 — conversion needs a known base; an unresolvable base currency
      // is a 400, never a silently unconverted series. §63.10.5 — unless the
      // caller declared one (the base it already knows, e.g. the position's
      // instrumentCurrency), which is only honoured when the local resolver is
      // silent.
      const declaredBase = c.req.query("baseCurrency")?.trim().toUpperCase() ?? null
      if (declaredBase && !CONVERSION_CURRENCIES.has(declaredBase)) {
        return c.json({ error: "BadRequest", message: `base currency not supported: ${declaredBase}` }, 400)
      }
      if (
        target.value &&
        !(await seriesBaseCurrency(getDb(), symbol)).currency &&
        !declaredBase
      ) {
        return c.json({ error: "BadRequest", message: "base currency unknown; cannot convert" }, 400)
      }
      const series = await getPriceBarSeries(getDb(), symbol, from, to, new Date(), {
        targetCcy: target.value,
        baseCcy: declaredBase,
        includePrevious: includePreviousParam === "true",
      })
      // §72.10 — same declaration as /price-history: absent when no conversion was
      // requested, present (possibly empty) when one was. This route converts in
      // SQL and the query filters the unconvertible rows out, so the dropped
      // dates have to be asked for separately.
      //
      // The base is `series.baseCurrency`, NOT `declaredBase`. `declaredBase` is
      // only the `?baseCurrency=` override and is null on the ordinary path where
      // the instrument's own currency resolves locally — the service converts
      // against the resolved base in that case, so asking about `declaredBase`
      // here would have reported nothing on exactly the requests that converted.
      let unconvertedDates: string[] | undefined
      if (target.value && series.baseCurrency && target.value.toUpperCase() !== series.baseCurrency.toUpperCase()) {
        unconvertedDates = await unconvertedDatesForWindow(
          getDb(),
          symbol,
          from,
          to,
          series.baseCurrency,
          target.value,
        )
      }
      return c.json({
        symbol: series.symbol,
        timeframe: "daily",
        stale: series.stale,
        currency: series.currency,
        baseCurrency: series.baseCurrency,
        fxFrom: series.fxFrom,
        ...(unconvertedDates ? { unconvertedDates } : {}),
        dates: series.dates,
        closes: series.closes,
      })
    },
  )

  registerPt2Routes(instruments)
  instruments.get(
    "/:symbol/ownership",
    openApi({
      tags: ["Instruments"],
      summary: "Ownership — SEC Form 4 insider transactions; aggregated 13F holder groups pending a provider",
      operationId: "getOwnership",
      responses: {
        200: { description: "Ownership", content: { "application/json": { schema: OwnershipDataSchema } } },
        401: UNAUTHORIZED,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      try {
        // SEC Form 4 insider transactions (openst). Aggregated 13F holder groups
        // (institutional/mutual-fund/insider) have no provider in this tier yet —
        // they degrade to empty arrays; upstream 404 also degrades to empty.
        const insider = await fetchInsiderTrading(symbol)
        return c.json({ symbol, ...toOwnershipData(symbol, insider) })
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )
  registerDividendResearchRoutes(instruments)
  return instruments
}

// ── News routes (stock-news.md N5) ────────────────────────────────────────
// Mounted at /api/news in index.ts via createNewsRoutes(); JWT-protected
// like the rest of instruments, returning contract NewsArticleList.
export function createNewsRoutes() {
  const news = new Hono()
  news.use("*", serviceOrUserMiddleware)

  news.get(
    "/articles",
    openApi({
      tags: ["News"],
      summary: "News articles for a ticker (or recent stored articles)",
      operationId: "getNewsArticles",
      parameters: [
        { name: "ticker", in: "query", schema: { type: "string" } },
        { name: "limit", in: "query", schema: { type: "integer", default: 20 } },
      ],
      responses: {
        200: {
          description: "Articles",
          content: { "application/json": { schema: NewsArticleListSchema } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const limitParam = Number(c.req.query("limit"))
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(Math.floor(limitParam), 100) : 20
      const ticker = (c.req.query("ticker") ?? "").trim()
      try {
        const rows = ticker
          ? await getNewsForTicker(getDb(), ticker, limit)
          : await getRecentNews(getDb(), limit)
        return c.json(toNewsArticleList(rows, ticker || undefined))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  news.get(
    "/stats",
    openApi({
      tags: ["News"],
      summary: "News stats for a ticker (stored rows; legacy wire shape)",
      operationId: "getNewsStats",
      parameters: [{ name: "ticker", in: "query", schema: { type: "string" } }],
      responses: {
        200: {
          description: "Stats",
          content: { "application/json": { schema: z.looseObject({}) } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const ticker = (c.req.query("ticker") ?? "AAPL").trim()
      try {
        const stats = await getNewsStats(getDb(), ticker)
        return c.json({ error: null, data: stats as unknown as Record<string, unknown> } satisfies components["schemas"]["NewsStats"])
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  return news
}

// The route factories below are appended via createInstrumentsRoutes extension:
export function registerPt2Routes(instruments: Hono) {
  /** Quarterly income rows shared by the research consumers. */
  async function loadQuarterlyIncome(symbol: string): Promise<Array<Record<string, unknown>>> {
    const rows = await loadStatementsThrough(
      getDb(),
      symbol,
      { statement: "income", period: "quarter" },
      () => fetchFundamentals(symbol, "income", "quarter"),
    )
    return rows.map((row) => row.payload)
  }

  /**
   * §79.2 — what the three statements are denominated in, and which provider
   * answered each. Both are facts the reader cannot recover: the statements come
   * from three independent provider walks, and the tab used to render all of them
   * through `formatCompact` with no currency at all, so a GPW name in PLN and a
   * US name in USD were indistinguishable on screen.
   *
   * Agreement is required ACROSS all three statements, not within one. A table
   * whose income statement is in EUR and whose balance sheet is in USD has no
   * single currency, and claiming one would be the defect this fixes, so a
   * disagreement drops the provider declaration entirely and lets the local
   * resolver answer — which reports `estimated`, not `provider`, because no
   * upstream said so. That distinction is the whole value of the field.
   *
   * The venue hint is the symbol's own suffix (`SAP.DE` → XETRA → DE → EUR).
   * It is a fact about where the security trades rather than a guess, so it
   * outranks the cross-listing ambiguity guard exactly as §72.4 requires, and it
   * is what lets a venue-qualified symbol with no `ticker_reference` listing
   * resolve at all (§71).
   *
   * Both facts now come off the STORED rows, not off the request (#51). A warm
   * read makes no provider call at all, so provenance read from the request would
   * report `null` for every stored symbol. The stored provider is also the honest
   * one after a provider switch: it names whoever last wrote the payload this
   * response was actually built from.
   */
  async function storedProvenance(
    routeSymbol: string,
    statements: Array<{ statement: string; rows: StoredRow[] }>,
  ): Promise<FundamentalsProvenance> {
    const byName = new Map(statements.map((s) => [s.statement, s.rows]))
    const providerOf = (name: string): string | null => {
      const providers = new Set(
        (byName.get(name) ?? []).map((r) => r.provider).filter((p): p is string => p !== null),
      )
      // One provider per statement, or the periods disagree about who answered —
      // in which case there is no single answer and null is the honest one.
      return providers.size === 1 ? [...providers][0]! : null
    }

    const declared = new Set<string>()
    for (const name of ["income", "balance", "cash"]) {
      const c = declaredStatementCurrency((byName.get(name) ?? []).map((r) => r.payload))
      if (c) declared.add(c)
    }
    const providerCurrency = declared.size === 1 ? [...declared][0] : null
    const suffix = symbolSuffix(routeSymbol)
    const venueExchange = suffix ? await getExchangeBySuffix(getDb(), suffix) : null
    const resolution = await resolveCurrency(getDb(), routeSymbol, providerCurrency, venueExchange)
    return {
      currency: resolution.currency,
      currencySource: resolution.currencySource,
      sources: {
        incomeStatement: providerOf("income"),
        balanceSheet: providerOf("balance"),
        cashFlow: providerOf("cash"),
      },
    }
  }

  instruments.get(
    "/:symbol/fundamentals",
    openApi({
      tags: ["Instruments"],
      summary: "Get fundamentals",
      operationId: "getFundamentals",
      responses: {
        200: {
          description: "Fundamentals data",
          content: { "application/json": { schema: z.looseObject({ financialHighlights: z.unknown() }) } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const routeSymbol = c.req.param("symbol").toUpperCase()
      const symbol = providerSymbol(routeSymbol)
      if (isSavingsBond(symbol)) {
        // Plan §37.2 — no financial statements exist for a savings-bond
        // emission; answer without probing the equity tier (§37).
        return c.json({ error: "NotFound", message: "Not applicable for savings bonds" }, 404)
      }
      try {
        // #51 — the three statements are three independent provider walks, so
        // each is stored and revalidated on its own clock.
        const db = getDb()
        const stored = await Promise.all(
          (["income", "balance", "cash"] as const).map((statement) =>
            loadStatementsThrough(
              db,
              symbol,
              { statement, period: "annual" },
              () => fetchFundamentals(symbol, statement, "annual"),
            ),
          ),
        )
        const [income, balance, cash] = stored

        // A symbol with no statements at all — an ETF, a fund, an unknown ticker
        // — used to answer 404 because the upstream walk 404'd, and it still
        // does. Without this the store would quietly turn that into a 200 with an
        // empty highlights block, which the UI renders as "no data" rather than
        // "not applicable".
        if (income.length === 0 && balance.length === 0 && cash.length === 0) {
          return c.json({ error: "NotFound", message: `No fundamentals for ${symbol}` }, 404)
        }

        return c.json(
          toFundamentals(
            income.map((r) => r.payload),
            balance.map((r) => r.payload),
            cash.map((r) => r.payload),
            await storedProvenance(routeSymbol, [
              { statement: "income", rows: income },
              { statement: "balance", rows: balance },
              { statement: "cash", rows: cash },
            ]),
          ),
        )
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/calendar",
    openApi({
      tags: ["Instruments"],
      summary: "Get earnings and dividend calendar for a symbol",
      operationId: "getInstrumentCalendar",
      responses: {
        200: {
          description: "Calendar entries near today",
          content: { "application/json": { schema: z.looseObject({ earnings: z.array(z.unknown()).optional(), exDividend: z.array(z.unknown()).optional() }) } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const routeSymbol = c.req.param("symbol").toUpperCase()
      const symbol = providerSymbol(routeSymbol)
      // §49.9 follow-up — the calendar must (a) reach the future: quarterly
      // dividends/earnings (ex-date and payment date) otherwise never qualify
      // as "upcoming"; and (b) keep the past lookback ≤ 30d: the fmp free tier
      // rejects a deeper `from` with 402 (premium) → openst blocks fmp for 24h
      // and nasdaq's calendar API is bot-blocked (403) — empty calendar.
      const { start, end } = todayRange(30, 120)
      if (isSavingsBond(symbol)) {
        // Plan §37.2 — no earnings/dividend calendar for an emission; skip
        // the equity calendar probes and the fetchProfile call.
        return c.json(toCalendar(symbol, [], [], "PLN"))
      }
      // A missing calendar window (upstream 404) degrades to empty lists.
      const orEmpty = async (p: Promise<unknown>) => {
        try {
          return await p
        } catch (e) {
          if (e instanceof UpstreamError && e.status === 404) return []
          throw e
        }
      }
      try {
        const [earningsRows, dividendRows] = await Promise.all([
          orEmpty(fetchCalendarEarnings(start, end)),
          orEmpty(fetchCalendarDividends(start, end)),
        ])
        // #71 — per-symbol dividends (past, declared, and predicted) from the
        // store. One walk on the first read of a symbol in this route, zero
        // afterwards; the global calendar fetch above remains as the GPW
        // fallback until fmp's 402 clears.
        const storedRows = await loadDividendsThrough(getDb(), routeSymbol, () => fetchDividendHistory(symbol))
        // Split per-symbol rows by role: a payment row whose *payment* date falls
        // in the window must not pull its possibly pre-window ex-date into the
        // exDividend array, and vice versa — one event's box never leaks its
        // sibling date (matching the global calendar's window semantics).
        const storedExRows = storedRows
          .filter((r) => r.exDate >= start && r.exDate <= end)
          .map((r) => ({ symbol: routeSymbol, ex_dividend_date: r.exDate, payment_date: null, amount: r.amount }))
        const storedPayRows = storedRows
          .filter((r) => r.paymentDate !== null && r.paymentDate >= start && r.paymentDate <= end)
          .map((r) => ({ symbol: routeSymbol, ex_dividend_date: null, payment_date: r.paymentDate, amount: r.amount }))
        const storedCalendarRows = [...storedExRows, ...storedPayRows]
        // §49.6 — the resolved instrument currency replaces the §36 profile
        // fallback; the contract requires a non-null currency.
        // §66.4 — resolver silence used to silently grant "USD". It is now the
        // named placeholder and the route logs it, so a research page can show
        // an unresolved currency instead of a plausible-looking wrong one.
        const resolvedCcy = await resolveInstrumentCurrency(getDb(), routeSymbol)
        if (!resolvedCcy) {
          console.warn(`[instruments] resolver silence for ${routeSymbol}; reporting the unresolved-currency placeholder`)
        }
        const currency = resolvedCcy ?? UNRESOLVED_CURRENCY
        // §52 insight from the spike: the global calendar is GPW-only in
        // practice, so per-symbol stored rows are what make non-GPW dividends
        // show up on the calendar at all. The merge lets GPW rows from the
        // global fetch still surface for symbols not yet read through the
        // store path.
        return c.json(toCalendar(symbol, earningsRows as any[], [...storedCalendarRows, ...(dividendRows as any[])], currency))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/dividends",
    openApi({
      tags: ["Instruments"],
      summary: "Get dividend history",
      operationId: "getDividends",
      responses: {
        200: {
          description: "Dividend history",
          content: { "application/json": { schema: z.looseObject({ history: z.array(z.unknown()).optional() }) } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const routeSymbol = c.req.param("symbol").toUpperCase()
      const symbol = providerSymbol(routeSymbol)
      try {
        const rows = await loadDividendsThrough(getDb(), routeSymbol, () => fetchDividendHistory(symbol))
        // §49.6 — thread the §47.4 currencySource treatment: the first
        // provider-declared row currency is the declaration; the single
        // resolver fills the silence. The response carries non-null `currency`
        // (fallback "USD" only when nothing is known) + `currencySource`.
        const providerCurrency = rows.find((r) => (r.currency ?? "").trim())?.currency ?? null
        const resolution = await resolveCurrency(getDb(), routeSymbol, providerCurrency)
        // Reshape the stored rows into the provider shape `toDividends` reads.
        const history = rows.map((r) => ({
          date: r.exDate, amount: r.amount, payment_date: r.paymentDate, currency: r.currency,
        }))
        return c.json(toDividends(history as any[], resolution))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/projections",
    openApi({
      tags: ["Instruments"],
      summary: "Analyst projections and price targets",
      operationId: "getProjections",
      responses: {
        200: {
          description: "Projections data",
          content: { "application/json": { schema: z.looseObject({ priceTarget: z.unknown().optional() }) } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      try {
        let consensus: Record<string, unknown> | undefined
        try {
          consensus = await fetchProjections(symbol)
        } catch {
          consensus = undefined
        }
        let quote: Record<string, unknown> | undefined
        try {
          quote = await fetchQuote(symbol)
        } catch {
          quote = undefined
        }
        // Baseline for the earnings/revenue estimate blocks: real reported
        // quarters (analyst forward estimates are FMP-premium).
        let quarterly: Array<Record<string, unknown>> = []
        try {
          quarterly = await loadQuarterlyIncome(symbol)
        } catch {
          quarterly = []
        }
        return c.json(toProjections(symbol, consensus as any, quote as any, quarterly))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/compare",
    openApi({
      tags: ["Instruments"],
      summary: "Comparable metrics snapshot for a symbol",
      operationId: "getCompare",
      responses: {
        200: {
          description: "Comparison snapshot",
          content: { "application/json": { schema: ResearchCompareSchema } },
        },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      try {
        const [profile, quote, metrics] = await Promise.all([
          fetchProfile(symbol),
          fetchQuote(symbol).catch(() => undefined),
          loadMetricsThrough(getDb(), symbol, () => fetchMetrics(symbol)).catch(() => null),
        ])
        return c.json(toCompare(profile as any, quote as any, (metrics ?? {}) as Row))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/price",
    openApi({
      tags: ["Instruments"],
      summary: "Historical price for a specific date",
      operationId: "getHistoricalPriceRoute",
      responses: {
        200: {
          description: "Historical price",
          content: { "application/json": { schema: z.looseObject({ symbol: z.string().optional(), date: z.string().optional(), price: z.number().nullish(), currency: z.string().optional() }) } },
        },
        400: UNAUTHORIZED,
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      const date = c.req.query("date")
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return c.json({ error: "BadRequest", message: "date query parameter must be YYYY-MM-DD" }, 400 as any)
      }
      const startD = new Date(Date.parse(date + "T00:00:00Z") - 10 * 86400_000)
      const { start, end } = { start: startD.toISOString().slice(0, 10), end: date }
      try {
        const rows = await fetchOhlcvWithBondFallback(symbol, start, end)
        // §66.4 — this route used to inherit toHistoricalPrice's `= "USD"`
        // default, so every historical price was labelled USD. Resolve the real
        // currency (the parameter is now required, so the compiler forces this).
        const histCcy = await resolveInstrumentCurrency(getDb(), symbol)
        if (!histCcy) {
          console.warn(`[instruments] resolver silence for ${symbol}; historical price reports the unresolved-currency placeholder`)
        }
        return c.json(toHistoricalPrice(symbol, date, rows, histCcy ?? UNRESOLVED_CURRENCY))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/seasonality",
    openApi({
      tags: ["Instruments"],
      summary: "Average monthly returns over a lookback window",
      operationId: "getSeasonality",
      responses: {
        200: { description: "Seasonality", content: { "application/json": { schema: z.looseObject({}) } } },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      const years = [3, 5, 10, 20].includes(Number(c.req.query("years"))) ? Number(c.req.query("years")) : 5
      const metricParam = c.req.query("metric")
      const metric = ["avg", "median", "min", "max"].includes(metricParam ?? "")
        ? (metricParam as "avg" | "median" | "min" | "max")
        : "avg"
      const start = new Date(Date.now() - (years + 1) * 365 * 86400_000).toISOString().slice(0, 10)
      const end = new Date().toISOString().slice(0, 10)
      try {
        const rows = await fetchOhlcvWithBondFallback(symbol, start, end)
        return c.json(toSeasonality(symbol, years, metric, rows))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/eps-surprises",
    openApi({
      tags: ["Instruments"],
      summary: "EPS surprise history derived from quarterly statements",
      operationId: "getEpsSurprises",
      responses: {
        200: { description: "EPS surprises", content: { "application/json": { schema: z.looseObject({}) } } },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      const quartersParam = Number(c.req.query("quarters"))
      const quarters = [5, 8, 12].includes(quartersParam) ? quartersParam : 8
      try {
        const rows = await loadQuarterlyIncome(symbol)
        const all = toEpsSurprises(symbol, rows)
        return c.json({ ...all, quarterly: (all.quarterly as unknown[]).slice(-quarters) })
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/investor-relations",
    openApi({
      tags: ["Instruments"],
      summary: "IR events derived from reported quarters + SEC filings",
      operationId: "getInvestorRelations",
      responses: {
        200: { description: "Events", content: { "application/json": { schema: z.array(z.looseObject({})) } } },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      try {
        const rows = await loadQuarterlyIncome(symbol)
        let filings: Array<Record<string, unknown>> | null = null
        try {
          filings = await fetchFilings(symbol)
        } catch {
          // filings may be missing for some tickers — degrade to quarters only
        }
        return c.json(toInvestorRelations(symbol, rows, filings))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/investor-relations/:eventId/transcript",
    openApi({
      tags: ["Instruments"],
      summary: "Transcript / MD&A text for an investor relations event",
      operationId: "getIrTranscript",
      responses: {
        200: { description: "Transcript", content: { "application/json": { schema: z.looseObject({}) } } },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      const eventId = c.req.param("eventId")
      try {
        let mda: Record<string, unknown> | null = null
        try {
          mda = await fetchMda(symbol)
        } catch {
          // MD&A unavailable — return structured empty transcript
        }
        return c.json(toIrTranscript(eventId, symbol, mda))
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )

  instruments.get(
    "/:symbol/peers",
    openApi({
      tags: ["Instruments"],
      summary: "Same-sector peers composed into compare rows",
      operationId: "getPeers",
      responses: {
        200: { description: "Peers", content: { "application/json": { schema: PeersResponseSchema } } },
        401: UNAUTHORIZED,
        502: UPSTREAM_ERROR,
      },
    }),
    async (c) => {
      const symbol = providerSymbol(c.req.param("symbol").toUpperCase())
      try {
        const profile = (await fetchProfile(symbol)) as OpenstProfile
        // Curated liquid large-cap candidate universe; peers are filtered by
        // live sector data from the provider tier.
        const candidates = PEER_UNIVERSE.filter((s) => s !== symbol).slice(0, 24)
        const profiles = await Promise.all(
          candidates.map(async (s) => {
            try {
              return { s, p: (await fetchProfile(s)) as OpenstProfile }
            } catch {
              return null
            }
          }),
        )
        const sector = str(profile.sector ?? profile.sector_long)
        const peerSymbols = profiles
          .filter((x): x is { s: string; p: OpenstProfile } =>
            Boolean(x && sector && str(x.p.sector ?? x.p.sector_long) === sector),
          )
          .slice(0, 4)
          .map((x) => x.s)
        const items = await Promise.all(
          [symbol, ...peerSymbols].map(async (sym) => {
            const prof = sym === symbol ? profile : ((await fetchProfile(sym)) as OpenstProfile)
            let quote: OpenstQuote | undefined
            let metrics: Row = {}
            try {
              quote = (await fetchQuote(sym)) as OpenstQuote
            } catch {
              /* price/metrics optional for peers */
            }
            try {
              // Peers compare metrics ACROSS symbols, so a sweep can now mix a
              // symbol stored today with one stored yesterday where before both
              // came from the same 24h cachest window. Ratios are not prices, so
              // that is a consistency change rather than a correctness one — but
              // it is the reason the metrics window is a day and not a month.
              metrics = ((await loadMetricsThrough(getDb(), sym, () => fetchMetrics(sym))) ?? {}) as Row
            } catch {
              /* optional */
            }
            return toCompare(prof, quote, metrics)
          }),
        )
        // §61.4 — the shared identity block needs a country and an asset class,
        // and the provider's compare rows carry neither. Enrich from the local
        // ticker reference with the same `ref.ticker === baseTicker` guard the
        // profile route uses, so a suffix-only match cannot attribute one
        // listing's country to another. `toCompare` stays pure — the lookup
        // is the route's job, because the reference is a local table.
        await Promise.all(
          items.map(async (item) => {
            const sym = item.symbol
            if (!sym) return
            try {
              const suffix = symbolSuffix(sym)
              const venueExchange = suffix ? await getExchangeBySuffix(getDb(), suffix) : null
              const [ref] = await searchTickerReference(getDb(), sym, 1, venueExchange)
              if (!ref || ref.ticker !== sym.split(".")[0]) return
              item.countryCode = ref.countryCode ?? null
              item.assetType = toInstrumentType(ref.assetType)
            } catch {
              /* reference table unavailable — the row degrades to symbol + name */
            }
          }),
        )
        return c.json({ symbol, items })
      } catch (e) {
        return upstreamErrorResponse(c, e)
      }
    },
  )
}

// Liquid US large caps spanning major sectors used as the peer-candidate pool.
const PEER_UNIVERSE = [
  "AAPL", "MSFT", "GOOGL", "AMZN", "NVDA", "META", "TSLA", "AVGO", "ORCL", "CRM",
  "AMD", "ADBE", "CSCO", "INTC", "QCOM", "TXN", "IBM", "NOW", "UBER", "SHOP",
  "JPM", "BAC", "WFC", "GS", "MS", "C", "V", "MA", "BRK.B", "BLK",
  "JNJ", "PFE", "MRK", "UNH", "ABBV", "TMO", "LLY", "NKE", "MCD", "SBUX",
  "WMT", "COST", "HD", "TGT", "KO", "PEP", "PG", "XOM", "CVX", "BA",
]
