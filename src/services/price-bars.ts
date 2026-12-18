/**
 * price-data-architecture (H3) — read-through daily close-price series.
 *
 * Serves `GET /instruments/:symbol/price-bars?from=&to=` from `price_bars_all`
 * (one SQL call). When the series is stale near today it fetches missing days
 * from cachest (→ openst), writes them to `price_bars` (overflow), and on the
 * first overflow write for a symbol runs the split boundary check. A circuit
 * breaker in `price_bar_metadata` stops upstream hammering after a failed fetch.
 */
import { eq, sql } from "drizzle-orm"
import type { DB } from "../db/index.js"
import { priceBarMetadata, priceBars, splitCandidates } from "../db/schema.js"
import {
  assetTypeForSymbol,
  normalizeAssetType,
  priceTierForSymbol,
  type AssetType,
} from "../db/tickerref-queries.js"
import {
  fetchOhlcv,
  fetchBondOhlcv,
  fetchCryptoOhlcv,
  fetchFundCategoryHistory,
  UpstreamError,
} from "../adapters/cachest.js"
import { providerSymbol, venueFreeSymbol } from "../adapters/symbol.js"
import { resolveInstrumentCurrency, normalizeProviderDeclaration } from "./instrument-currency.js"
import { fetchQuoteByAssetClass } from "./quote-dispatch.js"

// D81/34 — the asset-class helpers live in db/tickerref-queries.ts (shared
// with the quote dispatch); re-exported here for existing importers.
export { normalizeAssetType, assetTypeForSymbol }
export const lookupAssetType = assetTypeForSymbol
/** D81 asset class for price-bars routing (canonical lowercase). */
export type PriceBarAssetType = AssetType

const STALE_AFTER_DAYS = 3
/** §63.9.2 — cooldown after a failure whose upstream status says "there is
 * nothing to fetch" (a 404). Retrying an hour later is the point: the symbol
 * genuinely has no history and hammering it would be worse. */
export const COOLDOWN_MS = 60 * 60 * 1000
/** …and after a *transient* failure (429/502/503/504, a network error, a body that
 * would not parse). These say nothing about the symbol — most importantly
 * cachest returns 503 for its own rate limiter *without calling the upstream at
 * all* — so they must be retried in minutes, not parked for an hour. Before
 * §63.9.2 both cases shared one hour-long breaker, so a symbol that merely lost
 * a race in a 175-symbol sweep kept no price history for the rest of the day. */
export const TRANSIENT_COOLDOWN_MS = 5 * 60 * 1000
/** `last_error` is a diagnostic column, not a log store. */
const MAX_ERROR_CHARS = 300

/**
 * Normalize a raw `db.execute(sql`...`)` result to an array of rows. The
 * PGlite test driver returns `{ rows },` while the postgres-js prod driver
 * returns the row array directly; treat both the same.
 */
function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  const r = result as { rows?: unknown }
  return (Array.isArray(r?.rows) ? r.rows : []) as T[]
}

/** A single daily close bar as returned by the price_bars_all view. */
export interface PriceBarRow {
  symbol: string
  date: string
  close: string
  source: string
  /** Dataset precedence: US stooq rows beat other stooq datasets, then overflow. */
  sourcePriority?: number
}

/** Compact daily close series (mirrors the PriceBarSeries contract). */
export interface PriceBarSeriesResult {
  symbol: string
  stale: boolean
  /** ISO-4217 currency of the served closes — the `?currency=` target when
   * converted, the native base otherwise (§48.2). */
  currency: string | null
  /** ISO-4217 the closes are natively denominated in (§48.2). */
  baseCurrency: string | null
  /** Earliest fx_rates date covering the window; bars before it are
   * unconverted (native base). Null when no conversion was applied. */
  fxFrom: string | null
  dates: string[]
  closes: number[]
}

/**
 * Query `price_bars_all` — a single SQL call covering stooq + overflow.
 *
 * The view can hold duplicate (symbol, date) rows when an overflow write from
 * the passive write-through (openst) lands on a date stooq already covers. The
 * read path keeps both (the importer needs them), but their relative order for
 * an equal date is otherwise planner-dependent — make it deterministic by
 * sorting US stooq rows ahead of other stooq datasets and `openst` overflow
 * rows, so callers that index-of a date see the canonical listing first. The
 * series endpoint collapses the pair to the single highest-priority close
 * (`dedupeByDate`).
 */
export async function queryView(
  db: DB,
  symbol: string,
  from: string,
  to: string,
): Promise<PriceBarRow[]> {
  const result = await db.execute(sql`
    select symbol, date, close, source, source_priority as "sourcePriority"
    from instruments.price_bars_all
    where symbol = ${symbol}
      and date between ${from} and ${to}
    order by date asc, source_priority asc
  `)
  return rowsOf<PriceBarRow>(result)
}

/**
 * Keep one authoritative close per date — the FIRST occurrence.
 *
 * `price_bars_all` is a UNION ALL, so when an openst overflow write lands on a
 * date stooq already covers, the view carries both rows for that date. The read
 * is ordered stooq-first (see {@link queryView} / {@link conversionJoinSql}), so
 * the first occurrence IS the split-adjusted stooq close — the value this series
 * must serve.
 *
 * Applied to the series the `/price-bars` endpoint hands out, not to `queryView`
 * itself: a positional `dates[]`/`closes[]` response containing a date twice is
 * not a series, and every last-wins `Map` built from it (the wallets valuation
 * grid, the transfer close, the price audit) silently valued the day at the
 * lower-priority overflow close, overwriting the split-adjusted stooq one
 * (pfire-docs#84). `/history`'s local fallback (`localHistoryRows`) already
 * dropped the same duplicates stooq-first; this is the same rule for the
 * series leg.
 */
export function dedupeByDate<T extends { date: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const r of rows) {
    if (seen.has(r.date)) continue
    seen.add(r.date)
    out.push(r)
  }
  return out
}

/**
 * §48.2 — the parameterized conversion join (`price_bars_as`):
 * `close × rate(target)/rate(base)` over `price_bars_all ⨝ fx_rates`, both
 * rates EUR-quoted (the D27 cross-rate expressed in SQL). No new indexes
 * are needed — the fx joins are equality probes on the (rate_date, currency)
 * PK, and the ≤~2.5k-bar probe against the ~200k-row fx build side is a
 * trivial hash join (verified by EXPLAIN in the tests).
 *
 * §72.17 — a bar whose date has no rate row is now **absent**, not served
 * unconverted.
 *
 * It used to be served unconverted, by the `else b.close` branch below, while the
 * response declared `currency: <target>` for the whole series. That is a
 * base-currency number wearing the target's label, and the wallets valuation grid
 * multiplied it straight into a portfolio total. BTC-USD converted to PLN over
 * 2022-07-14..19 returned six dates, of which two were raw USD:
 *
 *   closes: [98986, 99330, 21190, 20779, 106003, 108667]   (PLN declared)
 *
 * 0.004 BTC read 85 PLN on 2022-07-16/17 and ~400 on the days either side, which
 * is a -78% crash and a +400% recovery in a quarter when BTC moved ~5%. The audit
 * saw a 410% one-day jump in the Crypto series; neither number was a market move.
 *
 * `fxFrom` (repeated on every row) is the earliest date that converted, and is
 * kept: it reports how much of the requested window was covered. Note the gap is
 * not necessarily a prefix — `fx_rates` coverage holes are scattered wherever a
 * pair is missing — so a consumer cannot infer convertibility from `fxFrom`
 * alone. That is why the fix is here, at the producer, rather than in each
 * caller. `convertSeries` (services/fx-convert.ts) carries the same rule for the
 * provider-fetched /history and /price legs.
 *
 * Exported so the EXPLAIN test can pin the plan shape of the real query.
 */
export function conversionJoinSql(
  symbol: string,
  from: string,
  to: string,
  baseCcy: string,
  targetCcy: string,
) {
  const base = baseCcy.toUpperCase()
  const target = targetCcy.toUpperCase()
  // EUR is the implicit fx base — there is no EUR row in fx_rates.
  const baseRate = base === "EUR" ? sql`1.0::numeric` : sql`fb.rate`
  const convertible =
    base === "EUR" ? sql`f.rate is not null` : sql`f.rate is not null and fb.rate is not null`
  // §72.17 — when a conversion was actually asked for, a bar that cannot be
  // converted is dropped rather than passed through in the source currency. A
  // same-currency series (base === target) needs no rate, so it is not filtered.
  const hasRates = base === target ? sql`true` : convertible
  return sql`
    select b.symbol,
      b.date,
      case when ${convertible} then b.close * f.rate / ${baseRate} else b.close end as close,
       b.source,
       b.source_priority as "sourcePriority",
      min(case when ${convertible} then b.date end) over () as "fxFrom"
    from instruments.price_bars_all b
    left join instruments.fx_rates f
      on f.rate_date = b.date and f.currency = ${target}
    left join instruments.fx_rates fb
      on fb.rate_date = b.date and fb.currency = ${base}
    where b.symbol = ${symbol}
      and b.date between ${from} and ${to}
      and (${hasRates})
    order by b.date asc, b.source_priority asc
  `
}

export async function queryViewAs(
  db: DB,
  symbol: string,
  from: string,
  to: string,
  baseCcy: string,
  targetCcy: string,
): Promise<Array<PriceBarRow & { fxFrom: string | null }>> {
  const result = await db.execute(conversionJoinSql(symbol, from, to, baseCcy, targetCcy))
  return rowsOf<PriceBarRow & { fxFrom: string | null }>(result).map((r) => ({
    ...r,
    fxFrom: (r.fxFrom as string | null) ?? null,
  }))
}

async function previousBar(
  db: DB,
  symbol: string,
  from: string,
  convertTo: { base: string; target: string } | null,
): Promise<PriceBarRow | null> {
  const result = await db.execute(sql`
    select distinct date from instruments.price_bars_all
    where symbol = ${symbol} and date < ${from}
    order by date desc
  `)
  const dates = rowsOf<{ date: string }>(result).map((row) => row.date)
  for (const previousDate of dates) {
    const rows = convertTo
      ? await queryViewAs(db, symbol, previousDate, previousDate, convertTo.base, convertTo.target)
      : await queryView(db, symbol, previousDate, previousDate)
    if (rows[0]) return rows[0]
  }
  return null
}

/**
 * §72.10 — the bar dates in `[from, to]` that `conversionJoinSql` **dropped**
 * because no FX rate existed for the pair.
 *
 * A separate query rather than a flag column on the main one, because the main
 * query filters the unconvertible rows out (`and (hasRates)`) — so it cannot
 * report what it removed. Adding the flag to it and filtering in TS would mean
 * shipping and mapping every dropped row through the route to learn a count,
 * which is strictly more work for the same answer.
 *
 * Only ever called when a conversion was actually requested, so the common
 * same-currency read pays nothing for it.
 */
export async function unconvertedDatesForWindow(
  db: DB,
  symbol: string,
  from: string,
  to: string,
  baseCcy: string,
  targetCcy: string,
): Promise<string[]> {
  const base = baseCcy.toUpperCase()
  const target = targetCcy.toUpperCase()
  // Same-currency needs no rate, so nothing is ever dropped — and `convertible`
  // would be meaningless here (it is the "no rate row" predicate).
  if (base === target) return []
  const convertible =
    base === "EUR" ? sql`f.rate is not null` : sql`f.rate is not null and fb.rate is not null`
  const result = await db.execute(sql`
    select b.date
    from instruments.price_bars_all b
    left join instruments.fx_rates f
      on f.rate_date = b.date and f.currency = ${target}
    left join instruments.fx_rates fb
      on fb.rate_date = b.date and fb.currency = ${base}
    where b.symbol = ${symbol}
      and b.date between ${from} and ${to}
      and not (${convertible})
    order by b.date asc
  `)
  return rowsOf<{ date: string }>(result).map((r) => String(r.date))
}

/** Last date present for a symbol across the whole view (for gap detection). */
export async function lastDateForSymbol(db: DB, symbol: string): Promise<string | null> {
  const result = await db.execute(sql`
    select max(date) as last_date
    from instruments.price_bars_all
    where symbol = ${symbol}
  `)
  return (rowsOf<{ last_date: string }>(result)[0]?.last_date as string | null) ?? null
}

/** Whether the series has a gap near today (off by more than the tolerance). */
export function hasGap(lastDate: string, now = new Date()): boolean {
  const last = new Date(`${lastDate}T00:00:00Z`)
  const deltaDays = Math.floor((now.getTime() - last.getTime()) / 86_400_000)
  return deltaDays > STALE_AFTER_DAYS
}

/** Read the circuit-breaker row for a symbol. */
async function readMetadata(db: DB, symbol: string) {
  const rows = await db
    .select()
    .from(priceBarMetadata)
    .where(eq(priceBarMetadata.symbol, symbol))
    .limit(1)
  return rows[0]
}

/**
 * Whether a failure is worth retrying soon rather than parking the symbol.
 *
 * §63.9.2. An `UpstreamError` carries the status cachest answered with, and
 * cachest's own rate limiter answers 503 *without asking the provider anything*
 * (plan §63.9) — so a 503 says nothing about whether the symbol has history.
 * Everything that is not an explicit "no such data" is treated as transient.
 * A non-`UpstreamError` (fetch threw, body would not parse, a DB error inside the
 * try block) is transient too: retrying it is cheap and parking it is not.
 */
export function isTransientFailure(error: unknown): boolean {
  if (error instanceof UpstreamError) return error.status !== 404
  return true
}

/**
 * §72.33 — the persisted outcome of a price-bar fetch, as a **classification**
 * rather than a string to be sniffed at read time.
 *
 * Before this the only persisted distinction was `lastError.includes("HTTP
 * 404")` — a substring match against free text, re-implemented at every call
 * site. Two consequences: a 404 whose message changed stopped being recognised
 * as permanent, and "the symbol has no series" was indistinguishable from "the
 * symbol does not exist", which is not the same question.
 *
 * The statuses, and what each one means for the breaker:
 *  - `ok` — fetched; the symbol has bars (newly written, or already stored).
 *  - `no_data` — the fetch SUCCEEDED and upstream returned nothing. This is the
 *    case that used to be silently `ok`: the code reached upstream, did not
 *    throw, and had nothing to show, which is not the same as priced.
 *  - `failed_transient` — 429/5xx/network/DB. Retrying is cheap; parking is not.
 *  - `failed_permanent` — 404. Upstream says there is no such series; an hour of
 *    breaker buys nothing but does no harm.
 *  - `sanity_failed` — fetched, but the bars were refused as impossible (§63.5).
 */
export type FetchStatus =
  | "ok"
  | "no_data"
  | "failed_transient"
  | "failed_permanent"
  | "sanity_failed"

/** Statuses that mean "upstream answered, and the answer was nothing". */
const PERMANENT_STATUSES = new Set<string>(["failed_permanent", "no_data"])

/**
 * §72.33 — whether a symbol has ANY price bar, from ANY source.
 *
 * Deliberately not `minOverflowDate`: that reads the `price_bars` overflow table
 * only, so a symbol served entirely from stooq reads as having nothing and would
 * be recorded `no_data` when it is in fact priced. That is the false-alarm
 * direction, which is the one that costs trust in the table. `price_bars_all` is
 * the union view the read path itself uses, so asking it is asking the same
 * question the API answers.
 */
export async function hasAnyBars(db: DB, symbol: string): Promise<boolean> {
  const result = await db.execute(sql`
    select 1 as present from instruments.price_bars_all where symbol = ${symbol} limit 1
  `)
  // `db.execute` returns `{ rows }` under node-postgres, not a bare array — the
  // same shape every other read in this file normalises through `rowsOf`.
  return rowsOf<{ present: number }>(result).length > 0
}

/** Cooldown that applies to a recorded fetch outcome. */
export function cooldownFor(status: string | null | undefined): number {
  // `lastError.includes("HTTP 404")` used to decide this. The classification is
  // the same fact, decided once at write time instead of re-derived from prose —
  // and it covers `no_data`, which the substring could never express.
  return status != null && PERMANENT_STATUSES.has(status) ? COOLDOWN_MS : TRANSIENT_COOLDOWN_MS
}

/** A one-line, bounded description of a failure for `price_bar_metadata.last_error`. */
export function describeFailure(error: unknown): string {
  const raw =
    error instanceof UpstreamError
      ? `HTTP ${error.status} ${error.message}`
      : `${(error as Error)?.name ?? "Error"}: ${(error as Error)?.message ?? String(error)}`
  return raw.length > MAX_ERROR_CHARS ? `${raw.slice(0, MAX_ERROR_CHARS - 1)}…` : raw
}

/**
 * Whether an earlier non-`ok` fetch should keep us from hitting upstream again.
 *
 * §63.5 — this covers `sanity_failed` as well as `failed`, and the distinction
 * matters: a symbol whose bars were refused for being impossible will be refused
 * again on the very next sweep, so a cooldown is what stops one bad symbol from
 * re-fetching its whole history on every pass.
 *
 * §72.33 — the cooldown is now derived from the persisted **classification**
 * (`cooldownFor`), not from `lastError` prose. The only reader of
 * `price_bar_metadata` in this repo is this function; wallets and the SPA read
 * nothing from it. So `fetchStatus` is a circuit-breaker record, NOT a quality
 * signal, and the earlier comments here claiming "every downstream reader takes
 * `ok` as priced" were wrong — there are none.
 */
export function recentlyFailed(
  meta: { lastFetchedAt: Date | null; fetchStatus: string } | undefined,
  now = new Date(),
  cooldownMs = COOLDOWN_MS,
): boolean {
  if (!meta || meta.fetchStatus === "ok" || !meta.fetchStatus || !meta.lastFetchedAt) return false
  return now.getTime() - meta.lastFetchedAt.getTime() < cooldownMs
}

/**
 * §63.5 — a bar whose close is this far from the last stored close is not a
 * market move. The 100x LSE-pence overflow (§63.5's RCA) was written through
 * this very function and valued a portfolio at 4.5M; 10x is already +900% in a
 * single day, which no listed instrument does.
 */
export const EXTREME_JUMP_RATIO = 10

export interface ExtremeJump {
  date: string
  prevClose: number
  close: number
  ratio: number
  /** A known split factor (2, 10, …) — a real corporate action, not a defect. */
  splitFactor: number | null
}

/**
 * Classify one incoming bar against the last stored close. `null` means the bar
 * is plausible and should be written.
 */
export function classifyJump(
  prevClose: number | null | undefined,
  close: number,
): ExtremeJump | null {
  const prev = Number(prevClose)
  if (!Number.isFinite(prev) || prev <= 0) return null
  if (!Number.isFinite(close) || close <= 0) return null
  const ratio = close / prev
  if (ratio > 1 / EXTREME_JUMP_RATIO && ratio < EXTREME_JUMP_RATIO) return null
  // Only the 1:10 / 1:20 forwards and 10:1 / 20:1 reverses can land inside
  // this band — every other factor is under 10x, which is exactly why the
  // threshold is 10x and not 2x. Those four are real corporate actions, so they
  // are reported as splits and written; `checkSplitBoundary` records them.
  return { date: "", prevClose: prev, close, ratio, splitFactor: matchSplitFactor(ratio) }
}

/**
 * #81 — a bar that jumps away from the last close and is back at that close on the
 * next bar. That shape is not a market move for an ETF or a fund; it is a bar quoted
 * in another currency (2025-10-24: ETFSP500.WA 252,6 → 60,31 → 257,8, XMBR.DE 46,1 →
 * 53,8 → 46,7, XDEW.MI 90,2 → 105,4 → 90,8; EUR/USD and PLN/EUR). The §63.5 guard
 * above only refuses 10x, so these passed and valued a portfolio 10 k short for a day.
 */
export interface RevertingBar {
  date: string
  prevClose: number
  close: number
  /** The close of the following bar, which is what shows the jump was not real. */
  nextClose: number
}

export interface OverflowWriteReport {
  written: number
  /** Bars refused because they jump from the last stored close (§63.5). */
  rejected: ExtremeJump[]
  /** Bars refused because they jump away and revert on the next bar (#81). */
  reverted: RevertingBar[]
  /** Dates of already-stored bars removed because the new bars showed they reverted (#81). */
  healed: string[]
}

/**
 * How far a bar must move, and how close the next bar must come back, for the move
 * to count as a reverting excursion. An ETF or fund does not move 12 % and return the
 * next day (the three 2025-10-24 bars moved 17 %, 17 % and 76 %; a semiconductor ETF
 * that fell 11,5 % on 2026-11-20 and gave most of it back is a real day and stays);
 * a single stock can, so it needs 25 %; crypto trades every day and is left alone.
 */
export const REVERSION_BACK_WITHIN = 0.04
const REVERSION_MIN_MOVE: Partial<Record<AssetType, number>> = { etf: 0.12, fund: 0.12, stock: 0.25 }

export function reversionThreshold(assetType: AssetType): number | null {
  return REVERSION_MIN_MOVE[assetType] ?? null
}

/**
 * Whether `cur` is a one-bar excursion from `prev` that `next` has returned from.
 * `threshold` is the smallest move that counts (see {@link reversionThreshold}).
 */
export function isRevertingExcursion(
  prev: number | null | undefined,
  cur: number,
  next: number | null | undefined,
  threshold: number,
): boolean {
  const p = Number(prev)
  const n = Number(next)
  if (!(p > 0) || !(n > 0) || !(cur > 0) || !Number.isFinite(p + cur + n)) return false
  const away = Math.abs(cur / p - 1)
  const back = Math.abs(n / p - 1)
  const apart = Math.abs(n / cur - 1)
  return away > threshold && back < REVERSION_BACK_WITHIN && apart > threshold
}

function logReversions(symbol: string, report: OverflowWriteReport): void {
  for (const r of report.reverted) {
    console.warn(
      `[price-bars] ${symbol} ${r.date}: close ${r.close} against ${r.prevClose} before and ${r.nextClose} after — ` +
        `a one-bar excursion, not written (#81)`,
    )
  }
  for (const d of report.healed) {
    console.warn(`[price-bars] ${symbol} ${d}: stored bar removed, the next bar shows it was a one-bar excursion (#81)`)
  }
}

/**
 * Upsert fetched daily bars into `price_bars` (overflow). `close` is stored as
 * a scaled string (numeric(28,8)).
 *
 * §63.5 — an extreme jump against the last stored close is **refused and
 * reported**, not written. A refused bar becomes a gap, which the existing
 * gap-detection already surfaces as a partial sum; a written one silently
 * becomes a 100x valuation. Splits are passed through and recorded separately
 * by `checkSplitBoundary`, so a real 10:1 reverse split is not mistaken for
 * the defect this guards against.
 */
export async function upsertOverflowBars(
  db: DB,
  symbol: string,
  bars: Array<{ date: string; close: string }>,
): Promise<OverflowWriteReport> {
  const lastRows = rowsOf<{ date: string; close: string }>(
    await db.execute(sql`
      select date, close from instruments.price_bars
      where symbol = ${symbol}
      order by date desc limit 2
    `),
  )
  let prevClose = lastRows[0]?.close != null ? Number(lastRows[0].close) : null
  const rejected: ExtremeJump[] = []
  const reverted: RevertingBar[] = []
  const healed: string[] = []
  const threshold = reversionThreshold(normalizeAssetType(await lookupAssetType(db, symbol)))

  // #81 — the newest stored bar had no following bar when it was written, so it could
  // not be judged. The first new bar is that following bar: if the stored one was a
  // one-bar excursion it is removed now, and the new bars are measured against the
  // close before it.
  if (threshold !== null && lastRows.length === 2 && bars.length > 0) {
    const [newest, before] = lastRows
    if (
      newest.date < bars[0].date &&
      isRevertingExcursion(Number(before.close), Number(newest.close), Number(bars[0].close), threshold)
    ) {
      await db.execute(sql`delete from instruments.price_bars where symbol = ${symbol} and date = ${newest.date}`)
      healed.push(newest.date)
      prevClose = Number(before.close)
    }
  }

  let written = 0
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    const close = Number(b.close)
    const jump = classifyJump(prevClose, close)
    if (jump) {
      // A known split factor is a corporate action, not a defect: write it and
      // let `checkSplitBoundary` record the discontinuity. Only a jump with no
      // split explanation is refused.
      if (jump.splitFactor === null) {
        rejected.push({ ...jump, date: b.date })
        continue
      }
    }
    if (
      threshold !== null &&
      i + 1 < bars.length &&
      isRevertingExcursion(prevClose, close, Number(bars[i + 1].close), threshold)
    ) {
      reverted.push({ date: b.date, prevClose: prevClose as number, close, nextClose: Number(bars[i + 1].close) })
      continue
    }
    await db
      .insert(priceBars)
      .values({ symbol, date: b.date, close: b.close, source: "openst" })
      .onConflictDoUpdate({
        target: [priceBars.symbol, priceBars.date],
        set: { close: sql`excluded.close`, source: sql`excluded.source` },
      })
    prevClose = close
    written++
  }
  return { written, rejected, reverted, healed }
}

/** Earliest overflow write date for a symbol (NULL if none yet). */
export async function minOverflowDate(db: DB, symbol: string): Promise<string | null> {
  const rows = await db
    .select({ d: sql<string>`min(${priceBars.date})` })
    .from(priceBars)
    .where(eq(priceBars.symbol, symbol))
  return rows[0]?.d ?? null
}

const SPLIT_FACTORS = [1 / 2, 1 / 3, 1 / 4, 1 / 5, 1 / 7, 1 / 10, 1 / 20, 2, 3, 4, 5, 7, 10, 20]
/** Margin around a known factor for the §63.5 write guard (`classifyJump`). */
const SPLIT_TOLERANCE = 0.03
/**
 * Margin around a known factor for the boundary check (#85). A real split is
 * exact; the margin only absorbs the price drift that can accumulate between
 * the two compared bars — a few percent, enough for a volatile name across
 * the boundary gap, narrow enough that a random move rarely lands inside a
 * factor band.
 */
const SPLIT_BOUNDARY_TOLERANCE = 0.05
/**
 * How close the first overflow bar must sit to the last stooq bar for the
 * boundary check to mean anything (#85). Overflow can carry the provider's
 * full history back to the 1980s while the stooq import ends wherever it
 * stopped; comparing those two closes spans a time gap, not a boundary, and
 * the resulting "ratio" is noise — a 1988-vs-2026 price ratio once matched
 * 10:1 (CAST.ST) without anything having split.
 */
const SPLIT_BOUNDARY_MAX_GAP_DAYS = 7

/** Map a ratio to its known split factor, else null. */
export function matchSplitFactor(ratio: number, tolerance = SPLIT_TOLERANCE): number | null {
  for (const f of SPLIT_FACTORS) {
    if (Math.abs(ratio - f) / f <= tolerance) return f
  }
  return null
}

/**
 * Detect a split discontinuity at the stooq/overflow boundary. Runs on the
 * first overflow write for a symbol; overflow already present means the
 * boundary is established and no re-check is needed.
 *
 * #85 — only a clean split signal is recorded. The two compared bars must be
 * time-adjacent (the series actually meet within SPLIT_BOUNDARY_MAX_GAP_DAYS)
 * and their close ratio must match a known split factor within
 * SPLIT_BOUNDARY_TOLERANCE. The smallest factor is 2, so only a move of about
 * 50% or more — a 1:2 / 2:1 split or larger — is signalled. Ambiguous ratios
 * (no clean factor match) and non-adjacent bars are not candidates and are
 * never recorded.
 */
export async function checkSplitBoundary(
  db: DB,
  symbol: string,
  stooqTicker: string,
): Promise<void> {
  if (minOverflowDate(db, symbol) === null) return
  const lastStooqRows = rowsOf<{ date: string; close: string }>(
    await db.execute(sql`
      select date, close from instruments.stooq_daily_us
      where ticker = ${stooqTicker}
      order by date desc limit 1
    `),
  )
  const firstOverflowRows = rowsOf<{ date: string; close: string }>(
    await db.execute(sql`
      select date, close from instruments.price_bars
      where symbol = ${symbol}
      order by date asc limit 1
    `),
  )
  const lastStooqClose = lastStooqRows[0]?.close
  const lastStooqDate = lastStooqRows[0]?.date
  const firstOverflowClose = firstOverflowRows[0]?.close
  const firstOverflowDate = firstOverflowRows[0]?.date
  if (lastStooqClose == null || firstOverflowClose == null) return
  if (lastStooqDate == null || firstOverflowDate == null) return
  // The boundary only exists when the series meet: the first overflow bar
  // within a week after the last stooq bar. Anything else compares prices
  // across a time gap, which is not a split discontinuity (#85).
  const gapDays = (Date.parse(firstOverflowDate) - Date.parse(lastStooqDate)) / 86_400_000
  if (!Number.isFinite(gapDays) || gapDays <= 0 || gapDays > SPLIT_BOUNDARY_MAX_GAP_DAYS) return

  const ratio = Number(firstOverflowClose) / Number(lastStooqClose)
  const factor = matchSplitFactor(ratio, SPLIT_BOUNDARY_TOLERANCE)
  if (factor === null) return
  await db
    .insert(splitCandidates)
    .values({
      symbol,
      detectedAt: new Date().toISOString().slice(0, 10),
      lastStooqDate,
      lastStooqClose,
      firstOverflowDate,
      firstOverflowClose,
      ratio: ratio.toFixed(6),
      suggestedFactor: factor.toFixed(6),
      suggestedRatio: ratio.toFixed(6),
    })
    .onConflictDoNothing()
}

/** Convert an OHLCV row from cachest/OpenBB into a compact close bar. */
export function ohlcvToClose(row: Record<string, unknown>): { date: string; close: string } | null {
  const rawDate = String(row.date ?? row.index ?? "")
  const date = rawDate.slice(0, 10)
  const close = Number(row.close)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(close)) return null
  return { date, close: close.toFixed(8) }
}

/** Resolve the stooq ticker form for a system symbol (US symbols carry .US). */
export function stooqTickerFor(symbol: string): string {
  return `${symbol.toUpperCase().split(".")[0]}.US`
}

/**
 * Which upstream serves a symbol's prices.
 *
 *   `fund_category` → /fund/history/{code}      (analizy.pl, e.g. ING01W)
 *   `standard`     → everything else
 *
 * Read from `ticker_reference.exchange` rather than from a list of known codes.
 * §72.39 step 5 shipped a hardcoded `FUND_CATEGORY_CODES` set here and §78
 * removed it: the decision belongs to the reference table, so the routing code
 * carries no provider knowledge at all. That matters because `upstreamFor` is
 * pure and cannot query the database itself — the caller resolves the tier (see
 * `priceTierForSymbol`) and passes it down.
 */
export type PriceBarTier = "standard" | "fund_category"

/**
 * D81 — resolve the cachest OHLCV upstream for an asset class.
 *
 *   crypto    → /crypto/ohlcv/{pair}        (pair kept as-is, e.g. BTC-USD)
 *   bond      → /fixedincome/ohlcv/{symbol} (savings-bond engine, e.g. ROD1033)
 *   corp_bond → /ohlcv/{symbol}             (biznesradar Catalyst, e.g. BST0327.WA)
 *   fund      → /ohlcv/{symbol}             (biznesradar TFI, e.g. NNEP25.TFI)
 *   stock/etf → /ohlcv/{symbol}             (equity tier, .US stripped for OpenBB)
 *
 * `tier = "fund_category"` overrides the fund row: the symbol is the provider's
 * own `(fund, category)` key, which biznesradar does not serve. `.TFI` symbols
 * keep the biznesradar route unchanged — NNEP65 reproduces 34 of 66 trades to the
 * cent there, and NNEP30's first trade sits 17 days inside ING82's window, so
 * diverting it could silently lose a bar.
 *
 * Only `stock`/`etf` ride the stooq-overflow split path (see getPriceBarSeries);
 * the other classes never touch stooq and write their series straight to overflow.
 */
export function upstreamFor(
  assetType: PriceBarAssetType,
  symbol: string,
  start: string,
  end: string,
  tier: PriceBarTier = "standard",
): Promise<Array<Record<string, unknown>>> {
  switch (assetType) {
    case "crypto":
      return fetchCryptoOhlcv(symbol, start, end)
    case "bond":
      return fetchBondOhlcv(venueFreeSymbol(symbol), start, end)
    case "corp_bond":
      return fetchOhlcv(symbol, start, end)
    case "fund":
      return tier === "fund_category"
        ? fetchFundCategoryHistory(symbol, start, end)
        : fetchOhlcv(symbol, start, end)
    case "stock":
    case "etf":
    default:
      return fetchOhlcv(providerSymbol(symbol), start, end)
  }
}

/**
 * §102 — the currency the provider says it serves this symbol's series in, or
 * null when it cannot be determined.
 *
 * This is the SAME source openst uses for its pence decision
 * (`_symbol_currency` → `get_quote(ticker).currency`), so it is a fact about the
 * bars this route serves, not a guess. Best-effort: a quote failure or a
 * non-string value returns null and the caller keeps the local resolution.
 */
async function providerSeriesCurrency(db: DB | null, symbol: string): Promise<string | null> {
  try {
    const quote = await fetchQuoteByAssetClass(db, symbol)
    const raw = quote?.currency
    if (typeof raw !== "string") return null
    return normalizeProviderDeclaration(raw)
  } catch {
    return null
  }
}

/**
 * §102 — the label currency for a served price series, with its provenance.
 *
 * Provider first (see {@link providerSeriesCurrency} and the §102 note in
 * {@link getPriceBarSeries}), local venue resolver only as the fallback. Shared
 * by the `/price-bars` and `/history` legs so both label a symbol identically.
 */
export async function seriesBaseCurrency(
  db: DB | null,
  symbol: string,
): Promise<{ currency: string | null; currencySource: "provider" | "estimated" | "unknown" }> {
  const provider = await providerSeriesCurrency(db, symbol)
  if (provider) return { currency: provider, currencySource: "provider" }
  const local = await resolveInstrumentCurrency(db, symbol)
  return local ? { currency: local, currencySource: "estimated" } : { currency: null, currencySource: "unknown" }
}

/**
 * Read-through daily close series. Returns the current DB state with a
 * `stale` flag. When stale and upstream is not cooling down, fills the gap.
 *
 * §48.2 — with `opts.targetCcy` (≠ the resolved base) the final read is the
 * currency-converted join (`queryViewAs`); the response then carries
 * `baseCurrency` + `fxFrom` and `currency` = the target. Same/absent target
 * short-circuits to the plain base series (identity, no join).
 */
export async function getPriceBarSeries(
  db: DB,
  symbol: string,
  from: string,
  to: string,
  now = new Date(),
  opts: { targetCcy?: string | null; baseCcy?: string | null; includePrevious?: boolean } = {},
): Promise<PriceBarSeriesResult> {
  const resolvedBase = await resolveInstrumentCurrency(db, symbol)
  // §102 — the series label is the provider's declared currency when it has one.
  //
  // §47.4 ranks the local, instrument-aware resolver ABOVE a provider mismatch,
  // and §72.4 documents why: for a cross-listed ticker a provider declares the
  // issuer's primary listing, so `resolveCurrency` treats the declaration as a
  // hint and lets the venue guess win. That precedence is right for a *profile*
  // ("what currency is this instrument"), but wrong for a *series label*: the
  // bars served here are the provider's own series, in the provider's own
  // currency — openst normalizes pence using the very same declaration — so a
  // venue guess that disagrees is describing a different listing. Left to the
  // resolver, `MFC` (bar 17.29 in USD, venue guess CAD from the TSX row) served
  // CAD and every consumer converted a correct number into a wrong one (§102).
  // So for the series label the provider outranks the local guess; the local
  // resolver still decides when the provider is silent (crypto 404s, funds, and
  // any symbol with no quote).
  const providerBase = await providerSeriesCurrency(db, symbol)
  // §63.10.5 — the caller's declared base wins ONLY where the local resolver is
  // silent. plan §48.3b already established that a caller which knows an
  // instrument's currency (wallets reads it off the position/transaction) fetches
  // `?currency=<base>`; the local resolver is a fallback for read paths that have
  // no such fact, not an authority that can veto the caller. Without this, a
  // ticker listed on several venues in different countries (AFL: NYSE+ASX,
  // META: NASDAQ+LSE+STO) made `?currency=` 400 — and since §48.2 refuses an
  // unresolvable base, one such position took its whole portfolio unvaluable.
  const declared = opts.baseCcy?.toUpperCase() ?? null
  //
  // §71 — DO NOT "fix" this by letting the caller win outright. Measured over
  // PROD's 98 open symbols, the two disagree on exactly two, and in BOTH the
  // resolver is right and the caller is corrupt:
  //
  //   CRI.WA  position CAD (a resolver guess that overwrote the import's PLN)
  //           → resolver PLN
  //   SRT.F   position GBP → resolver EUR
  //
  // So the resolver winning is currently what keeps the stored bar series out of
  // CAD and GBP. Inverting it would silently reintroduce the corruption these two
  // positions still carry, and nothing would fail — the same way nothing failed
  // when the currency was first wrong. The precedence is defensible only because
  // the resolver is venue-aware and the caller's value is whatever last wrote the
  // position; that is an argument to keep hardening the resolver (§71 removed
  // its two guesses), not an argument to hand authority to the caller.
  const baseCcy = providerBase ?? resolvedBase ?? declared
  const target = opts.targetCcy?.toUpperCase() ?? null
  const convertTo =
    target && baseCcy && target !== baseCcy.toUpperCase()
      ? { base: baseCcy, target: target.toUpperCase() }
      : null

  const full = convertTo
    ? await queryViewAs(db, symbol, from, to, convertTo.base, convertTo.target)
    : await queryView(db, symbol, from, to)
  const empty = full.length === 0
  const lastDate = await lastDateForSymbol(db, symbol)

  let stale = true
  let rows = full

  if (lastDate !== null && !hasGap(lastDate, now)) {
    stale = false
  } else if (empty || lastDate !== null) {
    const meta = await readMetadata(db, symbol)
    if (recentlyFailed(meta, now, cooldownFor(meta?.fetchStatus))) {
      stale = true
    } else {
      // D81 — route the gap fill by asset class (ticker_reference.asset_type,
      // falling back to `stock` when the symbol is unlisted so the equity path
      // is unchanged). stooqTicker is only meaningful for the stock/etf
      // split-boundary check; the other classes write straight to overflow.
      const assetType = normalizeAssetType(await lookupAssetType(db, symbol))
      // The tier comes from the reference table's venue column (plan §78), so
      // `upstreamFor` stays pure and carries no provider knowledge. A category
      // code is the provider's own (fund, category) key — biznesradar does not
      // serve it, and the equity walk would return 200 with zero bars.
      const tier = await priceTierForSymbol(db, symbol)
      const stooqTicker = stooqTickerFor(symbol) // keep .US for stooq boundary check
      const hadRowsBefore = (await minOverflowDate(db, symbol)) !== null
      try {
        const raw = (await upstreamFor(assetType, symbol, lastDate ?? "1900-01-01", to, tier)) ?? []
        const have = new Set(rows.map((r) => r.date))
        const bars = raw
          .map(ohlcvToClose)
          .filter((b): b is { date: string; close: string } => b !== null && !have.has(b.date))
        const hadNewBars = bars.length > 0
        const report = await upsertOverflowBars(db, symbol, bars)
        for (const r of report.rejected) {
          console.warn(
            `[price-bars] ${symbol} ${r.date}: close ${r.close} is ${r.ratio.toFixed(2)}x the last stored close ${r.prevClose}` +
              `${r.splitFactor ? ` (looks like a ${r.splitFactor}x split — not written)` : " — refused, §63.5"}`,
          )
        }
        logReversions(symbol, report)
        // `now` (not now()) so the breaker is measured against the same clock the
        // caller passed in — otherwise it is untestable and, in a replayed window,
        // nonsense.
        // §63.5 — a refused extreme jump is NOT `ok`: the fetch half-succeeded
        // (some bars may have landed) but the series is not trustworthy.
        //
        // §72.33 — and `ok` is not the only thing that needed saying out loud. It
        // used to be written whenever the fetch did not throw, so "upstream
        // answered with nothing" was recorded as priced. `hadNewBars` was already
        // computed (for the split-boundary check) and simply not consulted here.
        // A symbol that has bars in `price_bars` but nothing new to add is `ok`;
        // one with no bars at all is `no_data`, and gets the hour-long breaker
        // rather than being re-probed every sweep.
        //
        // This comment used to claim `sanity_failed` covered §72.33 too. It does
        // not — that splits fetched-but-impossible from could-not-fetch, which is
        // a different axis. §72.33 is fetched-but-empty vs does-not-exist, and
        // that is what `no_data` vs `failed_permanent` is.
        const sanityFailures = report.rejected.filter((r) => r.splitFactor === null)
        if (sanityFailures.length > 0) {
          const first = sanityFailures[0]
          const lastError =
            `sanity: close ${first.close} is ${first.ratio.toFixed(2)}x the last stored close ${first.prevClose} ` +
            `on ${first.date} (${sanityFailures.length} bar(s) refused, §63.5)`
          await db
            .insert(priceBarMetadata)
            .values({ symbol, lastFetchedAt: now, fetchStatus: "sanity_failed", lastError })
            .onConflictDoUpdate({
              target: priceBarMetadata.symbol,
              set: { lastFetchedAt: now, fetchStatus: "sanity_failed", lastError },
            })
        } else {
          // §72.33 — `no_data` when the symbol has nothing to price with at all.
          // The condition is "has bars from ANY source", not "has overflow bars":
          // a stooq-only symbol is priced, and recording it as `no_data` would be
          // a false alarm on every stooq-backed symbol in the fleet.
          const priced = hadRowsBefore || hadNewBars || (await hasAnyBars(db, symbol))
          const status: FetchStatus = priced ? "ok" : "no_data"
          const lastError = priced
            ? null
            : "upstream returned no bars and none are stored (§72.33: fetched, but nothing to price)"
          await db
            .insert(priceBarMetadata)
            .values({ symbol, lastFetchedAt: now, fetchStatus: status, lastError })
            .onConflictDoUpdate({
              target: priceBarMetadata.symbol,
              set: { lastFetchedAt: now, fetchStatus: status, lastError },
            })
        }
        if (!hadRowsBefore && hadNewBars && (assetType === "stock" || assetType === "etf")) {
          await checkSplitBoundary(db, symbol, stooqTicker).catch(() => undefined)
        }
        rows = convertTo
          ? await queryViewAs(db, symbol, from, to, convertTo.base, convertTo.target)
          : await queryView(db, symbol, from, to)
        stale = false
      } catch (e) {
        // §63.9.2 — record *why*, and let `recentlyFailed` above pick the cooldown
        // from it: a 404 keeps the hour-long breaker, a 503 (cachest's rate
        // limiter, which never reached the provider) only parks the symbol for
        // minutes. The bare `catch` used to make both indistinguishable.
        //
        // §72.33 — the permanence is decided HERE, once, and persisted as a
        // classification. It used to be re-derived at every read from a substring
        // of the message text, which meant a reworded 404 silently became
        // transient and a symbol that does not exist got retried every few
        // minutes for the rest of the day.
        const status: FetchStatus = isTransientFailure(e) ? "failed_transient" : "failed_permanent"
        const lastError = describeFailure(e)
        await db
          .insert(priceBarMetadata)
          .values({
            symbol,
            lastFetchedAt: now,
            fetchStatus: status,
            lastError,
          })
          .onConflictDoUpdate({
            target: priceBarMetadata.symbol,
            set: {
              lastFetchedAt: now,
              fetchStatus: status,
              lastError,
            },
          })
        stale = true
      }
    }
  }

  if (opts.includePrevious) {
    const previous = await previousBar(db, symbol, from, convertTo)
    if (previous) rows = [previous, ...rows]
  }

  // pfire-docs#84 — one authoritative close per date. The view may carry a
  // stooq/overflow pair for the same date; the served series keeps the
  // stooq-first occurrence, so no consumer ever sees the date twice.
  rows = dedupeByDate(rows)

  // §48.2 — bars with no fx row for their date stay in the base currency;
  // fxFrom marks the first converted date (null when nothing converted).
  let fxFrom: string | null = null
  if (convertTo) {
    for (const r of rows as Array<PriceBarRow & { fxFrom: string | null }>) {
      if (r.fxFrom !== null) {
        fxFrom = r.fxFrom
        break
      }
    }
  }

  return {
    symbol,
    stale,
    currency: convertTo ? convertTo.target : baseCcy,
    baseCurrency: baseCcy,
    fxFrom,
    dates: rows.map((r) => r.date),
    closes: rows.map((r) => Number(r.close)),
  }
}

/**
 * H4 — passive write-through.
 *
 * Called fire-and-forget (non-blocking) after a `/history` or `/price?date=`
 * response is served from openst. Upserts daily close bars into `price_bars`
 * so the overflow table accumulates organically for well-queried symbols,
 * without any dedicated scheduler.
 *
 * Errors are swallowed — the write-through is best-effort and must never
 * affect the response already sent to the client.
 */
export function backgroundUpsertBars(
  db: DB,
  symbol: string,
  rows: Array<{ date: string; close: number | string }>,
): void {
  if (rows.length === 0) return
  const bars = rows
    .map((r) => ({
      date: String(r.date).slice(0, 10),
      close: Number(r.close).toFixed(8),
    }))
    .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && Number.isFinite(Number(b.close)))
  if (bars.length === 0) return
  void upsertOverflowBars(db, symbol, bars)
    .then((report) => {
      logReversions(symbol, report)
      for (const r of report.rejected) {
        console.warn(
          `[price-bars] ${symbol} ${r.date}: close ${r.close} is ${r.ratio.toFixed(2)}x the last stored close ${r.prevClose}` +
            `${r.splitFactor ? ` (looks like a ${r.splitFactor}x split — not written; checkSplitBoundary records it)` : " — refused, §63.5"}`,
        )
      }
    })
    .catch(() => undefined)
}
