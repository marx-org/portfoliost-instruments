/**
 * #83 — dividend stats derived from the persisted stores.
 *
 * `GET /:symbol/metrics` answers only from the provider tier (cachest
 * `/equity/metrics` → openst → yfinance/fmp/intrinio). For symbols none of
 * those providers cover — typically GPW-listed funds/ETFs — openst 404s and
 * the route used to answer 404 as well, which hides the SPA's ENTIRE Key
 * Statistics card (`ResearchOverview.vue` `v-if="metrics"`) — the dividend
 * stats disappear with it even when openst holds the raw material (dividends,
 * prices, quote all serve for these symbols).
 *
 * This module derives the only two fields derivable from data already
 * persisted in the instruments DB:
 *
 *   - `trailingValuation.dividendPerShare` — the sum of paid amounts over the
 *     trailing 365 days.
 *   - `trailingValuation.dividendYield` — `100 × DPS / latest close`, in
 *     PERCENT POINTS: the same unit the provider rows deliver `dividend_yield`
 *     in (AAPL: `0.32` = 0.32%, verified against a live provider row) and the
 *     unit the SPA's `formatPercent` renders without rescaling.
 *
 * Everything else stays null: funds have no statements, so the rest of the
 * card would be dashes — the point is Div Yield + DPS filled, not a full card.
 *
 * Boundaries (issue #83):
 *   - DERIVE ONLY ON A MISS. A provider metrics row always wins; the route
 *     calls this only when `loadMetricsThrough` returns null.
 *   - NO STORE WRITES. Recomputed per request from the persisted `dividends`
 *     + `price_bars` stores (one read-through dividends query, one indexed
 *     price query). The metrics snapshot store stays provider-only — the
 *     peers/compare sweep reads the same store and must never see synthetic
 *     rows.
 *   - TTM WINDOW: rows with `status='paid'` whose basis — `payment_date` when
 *     present, the ex-date otherwise — falls in `[now-365d, now]` at request
 *     time. Rows with `amount IS NULL` (dividendmax forecasts) never count.
 *   - NO FX GUESSING: every counted row must declare the price currency,
 *     otherwise the whole derivation is refused. Conversion through the fx
 *     store is a possible follow-up, explicitly out of scope.
 *   - NO SPLIT ADJUSTMENT on the dividend amounts in v1 — a known, documented
 *     limitation, not a silent one. (The price leg inherits whatever the
 *     `price_bars_all` view serves, split adjustments included — that is the
 *     store's own semantics, the same series `/price-bars` serves.)
 *   - No staleness gate on the price bar: the issue specifies the window on
 *     the dividends side only. A stale bar yields a stale-but-honest yield.
 */
import { sql } from "drizzle-orm"
import type { DB } from "../db/index.js"
import { fetchDividendHistory } from "../adapters/cachest.js"
import { loadDividendsThrough } from "./dividends-store.js"
import { resolveInstrumentCurrency } from "./instrument-currency.js"

/** The `metrics.metric.derived` marker: which fields this response derived. */
export const DERIVED_METRIC_KEYS = ["dividendYield", "dividendPerShare"] as const

/** Trailing-twelve-months window, in days (#83). */
export const TTM_DAYS = 365

export interface DerivedDividendMetrics {
  /** Sum of paid amounts over the TTM window, in `currency`. */
  dividendPerShare: number
  /** `100 × DPS / latest close` — percent points, the provider `dividend_yield` unit. */
  dividendYield: number
  /** The currency both figures are denominated in (dividend == price currency, enforced). */
  currency: string
  /** Date of the close used as the denominator. */
  priceDate: string
  /** How many dividend rows were summed. */
  rowCount: number
}

export type DerivationOutcome =
  | { ok: true; metrics: DerivedDividendMetrics }
  | { ok: false; reason: string }

/** The slice of a stored dividend row the TTM window reads. */
export interface TtmDividendRow {
  exDate: string
  paymentDate: string | null
  amount: string | null
  currency: string | null
  status: string
}

export type TtmDpsResult = { dps: number; count: number } | { dps: null; reason: string }

function round(value: number, digits: number): number {
  const f = 10 ** digits
  return Math.round(value * f) / f
}

/** The UTC calendar date `days` before `today` — the TTM window's lower edge (inclusive). */
export function ttmCutoff(today: string, days = TTM_DAYS): string {
  const d = new Date(`${today}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

/**
 * Pure TTM window over stored dividend rows.
 *
 * A row counts when it is `paid`, its basis (`paymentDate` when present, the
 * ex-date otherwise) falls in `[ttmCutoff(today), today]`, and its amount is a
 * finite number — a NULL amount (a dividendmax forecast) never counts.
 *
 * Currency is enforced here, not by the caller: a counting row whose currency
 * is not `priceCurrency` refuses the WHOLE derivation rather than summing
 * across currencies without FX (#83 — no guessing). A null `priceCurrency`
 * refuses too — nothing can match an unknown currency.
 *
 * `dps` is rounded to the store's 8 fraction digits so float dust (0.57 +
 * 2.84 + 3.20) does not leak into the response.
 */
export function ttmDpsFromRows(
  rows: TtmDividendRow[],
  today: string,
  priceCurrency: string | null,
): TtmDpsResult {
  const cutoff = ttmCutoff(today)
  const contributing: TtmDividendRow[] = []
  for (const row of rows) {
    if (row.status !== "paid") continue
    const basis = row.paymentDate ?? row.exDate
    if (!basis || basis < cutoff || basis > today) continue
    if (row.amount === null || row.amount.trim() === "") continue
    if (!Number.isFinite(Number(row.amount))) continue
    contributing.push(row)
  }
  if (contributing.length === 0) return { dps: null, reason: "no_ttm_dividends" }
  const ccy = priceCurrency?.trim().toUpperCase() ?? null
  for (const row of contributing) {
    if ((row.currency ?? "").trim().toUpperCase() !== ccy) {
      return { dps: null, reason: "currency_mismatch" }
    }
  }
  const dps = round(
    contributing.reduce((sum, r) => sum + Number(r.amount), 0),
    8,
  )
  return { dps, count: contributing.length }
}

/**
 * The newest close from the unified price store (`price_bars_all` — stooq
 * datasets + the overflow table), one indexed query, no provider walk.
 *
 * For the newest date the highest-priority row wins (`source_priority asc`
 * tiebreak), mirroring the `/price-bars` dedupe semantics: a stooq/overflow
 * pair on one date serves the stooq close.
 *
 * Null when the symbol has no bar, the close is not a positive finite number,
 * or the store cannot be read (an environment without the view degrades to
 * "not derivable" — the route answers its 404 — rather than failing).
 */
export async function latestStoredClose(
  db: DB,
  symbol: string,
): Promise<{ date: string; close: number } | null> {
  let rows: unknown[]
  try {
    const result = await db.execute(sql`
      select date, close
      from instruments.price_bars_all
      where symbol = ${symbol}
      order by date desc, source_priority asc
      limit 1
    `)
    // The PGlite driver returns { rows }, the postgres-js prod driver the
    // array directly (same normalisation as price-bars.ts rowsOf).
    rows = Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])
  } catch {
    return null
  }
  const row = rows[0] as { date?: unknown; close?: unknown } | undefined
  if (row === undefined) return null
  const raw = row.date
  const date =
    raw instanceof Date
      ? raw.toISOString().slice(0, 10)
      : typeof raw === "string"
        ? raw.slice(0, 10)
        : null
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const close = Number(row.close)
  if (!Number.isFinite(close) || close <= 0) return null
  return { date, close }
}

/**
 * Derive `{ dividendPerShare, dividendYield }` for one symbol from the
 * persisted stores. `symbol` is the store key — the provider-symbol form the
 * `/metrics` route already holds (`.US` stripped, `.WA` kept), the same key
 * the research path and the price bars use.
 *
 * The dividends leg reads through `loadDividendsThrough` — the store's
 * sanctioned read path (bounded 7d revalidation, empty backoff), the same one
 * the research tab uses, so a cold symbol walks the provider tier once and a
 * symbol that never pays is not re-walked per request. The price leg is a
 * pure store read. Nothing is written to any store.
 *
 * Never throws on a data refusal — returns `{ ok: false, reason }` so the
 * route can log why the card stays hidden. Provider-tier errors from the
 * dividends walk propagate, exactly as they do on `/dividends`.
 */
export async function deriveDividendMetrics(
  db: DB,
  symbol: string,
  now: Date = new Date(),
): Promise<DerivationOutcome> {
  const today = now.toISOString().slice(0, 10)
  const rows = await loadDividendsThrough(db, symbol, () => fetchDividendHistory(symbol), null, now)
  if (rows.length === 0) return { ok: false, reason: "no_dividend_history" }

  const price = await latestStoredClose(db, symbol)
  if (price === null) return { ok: false, reason: "missing_price" }

  // Local resolution only — no provider walk, no FX (#83).
  const currency = await resolveInstrumentCurrency(db, symbol)
  if (currency === null) return { ok: false, reason: "unknown_price_currency" }

  const ttm = ttmDpsFromRows(rows, today, currency)
  if (ttm.dps === null) return { ok: false, reason: ttm.reason }

  return {
    ok: true,
    metrics: {
      dividendPerShare: ttm.dps,
      dividendYield: round((100 * ttm.dps) / price.close, 6),
      currency: currency.toUpperCase(),
      priceDate: price.date,
      rowCount: ttm.count,
    },
  }
}
