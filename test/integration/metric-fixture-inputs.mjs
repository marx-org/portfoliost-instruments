// Test-only metadata construction, not a second finance engine or production defaults.
import { readFileSync } from "node:fs"
const data = JSON.parse(readFileSync(new URL("../fixtures/dividend-research/metric-inputs.json", import.meta.url), "utf8"))
export function metricInputs() {
  const day = data.asOf.slice(0, 10)
  const fact = (value, extra = {}) => ({ value, currency: "USD", basis: "annual", periodEnd: "2025-12-31", knownAt: data.knownAt,
    source: data.source, coverageComplete: true, shareBasis: "ordinary_common_share", shareAsOf: day, shareComparable: true, ...extra })
  const annual = (values, basis) => data.years.map((year, i) => ({ year, periodEnd: `${year}-12-31`, value: values[i], currency: "USD", basis,
    complete: true, source: data.source, knownAt: data.knownAt, shareAsOf: `${year}-12-31`, shareComparable: true }))
  const financial = Object.fromEntries(Object.entries(data.financial).map(([key, value]) => [key, fact(value,
    key.startsWith("opening") ? { periodEnd: "2024-12-31" } : {})]))
  const yieldHistory = Array.from({ length: 60 }, (_, i) => ({ date: new Date(Date.UTC(2021, i + 1, 0)).toISOString().slice(0, 10), yieldPercent: i < 20 ? 1 : i < 40 ? 2 : 3,
    currency: "USD", complete: true, basis: "point_in_time" }))
  return { asOf: data.asOf, price: fact(data.price, { basis: "market", periodEnd: day, knownAt: data.asOf }),
    paidTtmDps: fact(data.paidTtmDps, { basis: "paid_regular_TTM", periodEnd: day, knownAt: data.asOf }),
    annualDps: annual(data.dps, "regular_paid_annual_dps"), annualRevenue: annual(data.revenue, "annual_revenue"), annualEps: annual(data.eps, "diluted_annual_eps"),
    splits: [], splitsComplete: true, financial,
    forward: { confirmedAnnual: true, ...Object.fromEntries(Object.entries(data.forward).map(([key, value]) => [key, fact(value, { basis: "forward_annual", periodEnd: "2027-12-31" })])) },
    yieldHistory, commonEquity: true }
}
