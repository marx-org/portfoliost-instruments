// Real module store/adapter proof on isolated tmpfs PostgreSQL, never production.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { closeDb, getDb } from "../../dist/db/index.js"
import { buildDividendYearSeries, buildFinancialTrendDatasets, loadResearchDatasetInputs } from "../../dist/services/dividend-research-series.js"

const fixture = JSON.parse(readFileSync("test/fixtures/dividend-research/dataset-inputs.json", "utf8"))
const mode = process.argv[2]
assert.ok(mode === "cold" || mode === "warm")
try {
  const data = await loadResearchDatasetInputs(getDb(), fixture.symbol, { now: new Date(fixture.now) })
  const charts = buildFinancialTrendDatasets(data.statements, { asOf: "2026-11-29", range: "all" })
  assert.equal(charts.length, 6)
  assert.equal(charts[0].series[0].points.at(-1).value, 120)
  assert.equal(charts[1].series[0].points.at(-1).value, 30)
  assert.equal(charts[2].series[1].points.at(-1).value, 4)
  assert.equal(charts[4].series[0].points.at(-1).value, 8)
  assert.equal(charts[5].series[2].points.at(-1).value, 20)
  const years = buildDividendYearSeries(data.dividends, { asOf: "2026-11-29", splitsComplete: true, coverage: [{ start: "2025-01-01", end: "2025-12-31", currency: "USD", paidComplete: true, typeComplete: true, source: "Original complete test coverage" }] })
  assert.equal(years[0].paid.regular, 3)
  assert.equal(years[0].paid.special, 5)
  assert.equal(years.find((r) => r.period.key === "2027").predicted.regular, null)
  if (mode === "cold") {
    const stats = await (await fetch("http://cachest:8080/stats")).json()
    assert.deepEqual(stats, { fundamentals: 3, dividends: 1 })
  }
  console.log(`${mode} dataset smoke passed: fiscal/sign/share/debt reconciliation, regular/special/forecast lineage; ${mode === "warm" ? "cache edge down after Redis restart, persisted read succeeds" : "three statement and one dividend HTTP walks"}.`)
} finally { await closeDb() }
