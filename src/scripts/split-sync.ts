import postgres from "postgres"
import { internalServiceUrl } from "../services/internal-url.js"

type ProviderEvent = {
  symbol: string
  effectiveDate: string
  numerator: number
  denominator: number
  factor: number
  splitType?: string | null
  provider: string
}

type SplitResponse = {
  status: "confirmed" | "confirmed_empty" | "unsupported" | "unavailable" | "malformed" | "stale"
  provider: string | null
  events: ProviderEvent[]
}

const sql = postgres(process.env.DATABASE_URL ?? "postgres://portfoliost:portfoliost@postgres:5432/portfoliost")
const cacheUrl = internalServiceUrl(process.env.API_CACHest_URL ?? process.env.API_CACHEST_URL, "cache")
const walletsUrl = internalServiceUrl(process.env.API_WALLETS_URL, "wallets")

async function fetchSplits(symbol: string): Promise<SplitResponse> {
  const res = await fetch(`${cacheUrl}/splits/${encodeURIComponent(symbol)}`, {
    signal: AbortSignal.timeout(120_000),
    redirect: "error",
  })
  const body = await res.json() as SplitResponse
  if (!res.ok) throw new Error(`cachest returned ${res.status}`)
  if (res.headers.get("X-Cache-Stale-Reason")) return { ...body, status: "stale", events: [] }
  return body
}

async function recordCandidate(symbol: string, response: SplitResponse, event: ProviderEvent) {
  const now = new Date().toISOString().slice(0, 10)
  const evidence = JSON.stringify({
    source: "split-sync",
    providerResponse: response,
    observedAt: new Date().toISOString(),
  })
  // Confirmed events always carry an effective date, so the partial unique
  // index on (symbol, effective_date) is the conflict target. Event-less rows
  // are no longer staged (#85), which is why the detected_at target is gone.
  const conflictTarget = sql`(symbol, effective_date) WHERE effective_date IS NOT NULL`
  const rows = await sql`
    INSERT INTO instruments.split_candidates (
      symbol, detected_at, effective_date, provider, provider_numerator,
      provider_denominator, provider_factor, provider_status, evidence, status
    ) VALUES (
      ${symbol}, ${now}, ${event.effectiveDate}, ${response.provider},
      ${event.numerator}, ${event.denominator},
      ${event.factor}, ${response.status}, ${evidence}::jsonb, 'pending'
    )
    ON CONFLICT ${conflictTarget}
    DO UPDATE SET
      provider = excluded.provider,
      provider_numerator = excluded.provider_numerator,
      provider_denominator = excluded.provider_denominator,
      provider_factor = excluded.provider_factor,
      provider_status = excluded.provider_status,
      evidence = excluded.evidence
    RETURNING status
  `
  return rows[0]?.status as string | undefined
}

async function applyConfirmed(symbol: string, event: ProviderEvent, status: string | undefined) {
  if (status === "applied" || status === "dismissed") return "skipped"
  const res = await fetch(`${walletsUrl}/internal/apply-split`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ symbol, factor: event.factor, effectiveDate: event.effectiveDate, source: `openst:${event.provider}` }),
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  })
  if (!res.ok) throw new Error(`wallets returned ${res.status}: ${await res.text()}`)
  await sql`
    UPDATE instruments.split_candidates
       SET status = 'applied', applied_at = now(), reviewed_at = now(), reviewed_by = 'split-sync'
     WHERE symbol = ${symbol} AND effective_date = ${event.effectiveDate}
  `
  return "applied"
}

export async function runSplitSync() {
  // #110 — scan every stock position we have EVER held, not just the open
  // ones. A split on a closed position still has to restate its historical
  // transactions (quantity*cum, price/cum), and the open-position scan was the
  // only detection path: a symbol bought and sold in 2022 (e.g. NOW, 5:1)
  // never entered split_events, so the price audit compared pre-split trades
  // against split-adjusted bars. is_open/quantity filters are gone on purpose;
  // a fully-closed lot (quantity 0) is exactly the case this exists for.
  const positions = await sql`
    SELECT DISTINCT symbol
      FROM portfolios.positions
     WHERE asset_type = 'STOCK'
       AND symbol IS NOT NULL
     ORDER BY symbol
  `
  const summary = { symbols: positions.length, confirmed: 0, applied: 0, noSignal: 0, failed: 0 }
  for (const row of positions) {
    const symbol = String(row.symbol).toUpperCase()
    try {
      const response = await fetchSplits(symbol)
      if (response.status === "confirmed" && response.events.length > 0) {
        summary.confirmed += response.events.length
        for (const event of response.events) {
          const status = await recordCandidate(symbol, response, event)
          if (await applyConfirmed(symbol, event, status) === "applied") summary.applied++
        }
      } else {
        // #85 — a response without a confirmed event carries no split signal:
        // `unavailable`/`unsupported`/`malformed`/`stale` mean the provider
        // could not answer, `confirmed_empty` means it answered "no splits".
        // Staging these as pending candidates is what flooded the review
        // queue (11k rows by 2026-12-18, every one of them a non-signal).
        // Log and count them; they are never recorded.
        summary.noSignal++
        console.warn(`[split-sync] ${symbol}: ${response.status} — no split signal, nothing recorded`)
      }
    } catch (error) {
      summary.failed++
      console.error(`[split-sync] ${symbol}:`, error)
    }
  }
  return summary
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runSplitSync()
    .then(async (summary) => { console.log(JSON.stringify(summary)); await sql.end() })
    .catch(async (error) => { console.error(error); await sql.end(); process.exitCode = 1 })
}
