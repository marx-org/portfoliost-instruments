import { sql } from "drizzle-orm"
import type { DB } from "../db/index.js"

/** Shared D26 availability source for the public registry and operator imports. */
export async function availableCurrencyCodes(db: DB): Promise<string[]> {
  const result = await db.execute(sql`select distinct currency from instruments.fx_rates order by currency`)
  const rows = (Array.isArray(result) ? result : (result as unknown as { rows: { currency: string }[] }).rows) as { currency: string }[]
  // EUR is the existing FX base; all other currencies come from actual rates.
  return [...new Set(["EUR", ...rows.map((row) => row.currency)])]
}
