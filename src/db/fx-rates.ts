/**
 * plan §48.2 — rate lookups on `instruments.fx_rates`.
 *
 * The conversion join itself lives with the price read path
 * (services/price-bars.ts, `queryViewAs`) — one parameterized query over
 * `price_bars_all ⨝ fx_rates ⨝ fx_rates`. This module serves the genuine
 * rate-only needs that cannot ride the join: the provider-fetched series
 * (`/history`) and the single price (`/price`) read the raw rates and convert
 * with `@marx-org/contracts/fx` (D27 — the conversion math never lives here).
 */
import { sql } from "drizzle-orm"
import type { DB } from "./index.js"

export interface FxRateRow {
  rateDate: string
  currency: string
  rate: string
}

/** Normalize a raw `db.execute(sql`...`)` result to an array of rows
 * (PGlite returns `{ rows }`, postgres-js returns the row array). */
function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  const r = result as { rows?: unknown }
  return (Array.isArray(r?.rows) ? r.rows : []) as T[]
}

function inList(currencies: string[]) {
  return sql`(${sql.join(currencies.map((c) => sql`${c.toUpperCase()}`), sql`, `)})`
}

/** All rate rows for the given currencies within [from, to] — one read. */
export async function fxWindow(
  db: DB,
  currencies: string[],
  from: string,
  to: string,
): Promise<FxRateRow[]> {
  const result = await db.execute(sql`
    select rate_date, currency, rate
    from instruments.fx_rates
    where currency in ${inList(currencies)}
      and rate_date between ${from} and ${to}
    order by rate_date asc
  `)
  return rowsOf<{ rate_date: string; currency: string; rate: string }>(result).map((r) => ({
    rateDate: r.rate_date,
    currency: r.currency,
    rate: r.rate,
  }))
}

export interface LatestRate {
  currency: string
  rateDate: string
  rate: string
}

/** Newest rate row per currency with `rate_date <= asOf` — one read.
 * Currencies without a row on or before `asOf` are absent from the result. */
export async function latestFxRates(
  db: DB,
  currencies: string[],
  asOf: string,
): Promise<LatestRate[]> {
  const result = await db.execute(sql`
    select distinct on (currency) currency, rate_date, rate
    from instruments.fx_rates
    where currency in ${inList(currencies)}
      and rate_date <= ${asOf}
    order by currency, rate_date desc
  `)
  return rowsOf<{ currency: string; rate_date: string; rate: string }>(result).map((r) => ({
    currency: r.currency,
    rateDate: r.rate_date,
    rate: r.rate,
  }))
}

/** Distinct rate dates on/before `asOf`, newest first (walk-back source). */
export async function distinctRateDatesBefore(
  db: DB,
  asOf: string,
  limit = 10,
): Promise<string[]> {
  const result = await db.execute(sql`
    select distinct rate_date
    from instruments.fx_rates
    where rate_date <= ${asOf}
    order by rate_date desc
    limit ${limit}
  `)
  return rowsOf<{ rate_date: string }>(result).map((r) => r.rate_date)
}

/** One day's full EUR-quoted table (currency → rate). */
export async function ratesTableForDate(db: DB, date: string): Promise<Record<string, number>> {
  const rows = await db.execute(sql`
    select currency, rate
    from instruments.fx_rates
    where rate_date = ${date}
  `)
  const t: Record<string, number> = {}
  for (const r of rowsOf<{ currency: string; rate: string }>(rows)) {
    t[r.currency] = Number(r.rate)
  }
  return t
}

/**
 * In-process memo for the pair-rate lookup (`/api/internal/fx-rates`).
 *
 * A cold Saldo kont load asks that endpoint for hundreds of dated pairs, and each
 * answer cost two queries over the same few dozen day-tables. A day's table and
 * the "dates on or before X" list only change when an import lands rows for that
 * range, so they are kept for a short TTL rather than forever. One memo per `db`
 * instance (production has one; tests build their own). Failures are not kept.
 */
const FX_MEMO_TTL_MS = 10 * 60 * 1000
const FX_MEMO_MAX = 1000

interface MemoEntry<T> {
  expires: number
  value: Promise<T>
}

class Memo<T> {
  private readonly entries = new Map<string, MemoEntry<T>>()

  get(key: string, load: () => Promise<T>): Promise<T> {
    const now = Date.now()
    const hit = this.entries.get(key)
    if (hit && hit.expires > now) return hit.value
    const value = load()
    const entry = { expires: now + FX_MEMO_TTL_MS, value }
    this.entries.delete(key)
    this.entries.set(key, entry)
    if (this.entries.size > FX_MEMO_MAX) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key)
    })
    return value
  }
}

const memos = new WeakMap<object, { dates: Memo<string[]>; tables: Memo<Record<string, number>> }>()

function memoFor(db: DB) {
  let m = memos.get(db as object)
  if (!m) {
    m = { dates: new Memo(), tables: new Memo() }
    memos.set(db as object, m)
  }
  return m
}

/** {@link distinctRateDatesBefore}, memoized per `(asOf, limit)`. */
export function cachedRateDatesBefore(db: DB, asOf: string, limit = 10): Promise<string[]> {
  return memoFor(db).dates.get(`${asOf}|${limit}`, () => distinctRateDatesBefore(db, asOf, limit))
}

/** {@link ratesTableForDate}, memoized per date. Callers must not mutate the result. */
export function cachedRatesTableForDate(db: DB, date: string): Promise<Record<string, number>> {
  return memoFor(db).tables.get(date, () => ratesTableForDate(db, date))
}

/** Drop every memoized lookup for `db` — for tests that change rate rows. */
export function clearFxRateMemo(db: DB): void {
  memos.delete(db as object)
}
