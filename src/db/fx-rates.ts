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
 * A cold Saldo kont load asks that endpoint for hundreds of dated pairs spread
 * over many different days, so a per-day memo still pays two queries for nearly
 * every call. The memo is therefore per calendar year: one query loads every
 * day-table of a year (~260 days x ~30 currencies), and any lookup in that year
 * - and its walk-back over the previous days - is a map read. The current
 * year's data grows with each import, so every entry has a short TTL. One memo
 * per `db` instance (production has one; tests build their own). Failed loads
 * are not kept.
 */
const FX_MEMO_TTL_MS = 10 * 60 * 1000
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
    this.entries.set(key, entry)
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key)
    })
    return value
  }
}

/** A year's day-tables, newest day first. */
type YearTables = Array<{ date: string; table: Record<string, number> }>

interface YearMemos {
  years: Memo<YearTables>
  bounds: Memo<{ minYear: number; maxYear: number } | null>
}

const memos = new WeakMap<object, YearMemos>()

async function loadBounds(db: DB): Promise<{ minYear: number; maxYear: number } | null> {
  const [row] = rowsOf<{ min: unknown; max: unknown }>(
    await db.execute(sql`select min(rate_date) as min, max(rate_date) as max from instruments.fx_rates`),
  )
  if (!row || row.min == null || row.max == null) return null
  return { minYear: Number(String(row.min).slice(0, 4)), maxYear: Number(String(row.max).slice(0, 4)) }
}

async function loadYear(db: DB, year: number): Promise<YearTables> {
  const rows = rowsOf<{ rate_date: unknown; currency: string; rate: string }>(
    await db.execute(sql`
      select rate_date, currency, rate
      from instruments.fx_rates
      where rate_date >= ${`${year}-01-01`} and rate_date <= ${`${year}-12-31`}
      order by rate_date desc
    `),
  )
  const byDate = new Map<string, Record<string, number>>()
  for (const r of rows) {
    const date = String(r.rate_date).slice(0, 10)
    let table = byDate.get(date)
    if (!table) {
      table = {}
      byDate.set(date, table)
    }
    table[r.currency] = Number(r.rate)
  }
  return [...byDate].map(([date, table]) => ({ date, table }))
}

function yearMemo(db: DB): YearMemos {
  let m = memos.get(db as object)
  if (!m) {
    m = { years: new Memo(), bounds: new Memo() }
    memos.set(db as object, m)
  }
  return m
}

/**
 * The newest `limit` day-tables on or before `asOf`, newest first - what
 * {@link distinctRateDatesBefore} + {@link ratesTableForDate} return together,
 * served from the per-year memo. Callers must not mutate the tables.
 */
export async function ratesWalkBack(
  db: DB,
  asOf: string,
  limit = 10,
): Promise<Array<{ date: string; table: Record<string, number> }>> {
  const direct = async () => {
    const dates = await distinctRateDatesBefore(db, asOf, limit)
    return Promise.all(dates.map(async (date) => ({ date, table: await ratesTableForDate(db, date) })))
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return direct()

  const bounds = await yearMemo(db).bounds.get("bounds", () => loadBounds(db))
  if (!bounds) return []
  const out: YearTables = []
  for (let year = Math.min(Number(asOf.slice(0, 4)), bounds.maxYear); year >= bounds.minYear && out.length < limit; year--) {
    const tables = await yearMemo(db).years.get(String(year), () => loadYear(db, year))
    for (const t of tables) {
      if (t.date <= asOf) out.push(t)
      if (out.length >= limit) break
    }
  }
  return out
}

/** Drop every memoized lookup for `db` - for tests that change rate rows. */
export function clearFxRateMemo(db: DB): void {
  memos.delete(db as object)
}
