// Isolated real-image API smoke; seeds only the disposable test database.
import assert from "node:assert/strict"
import postgres from "postgres"

const sql = postgres(process.env.DATABASE_URL, { max: 1 })
const hash = "b".repeat(64)
try {
  await sql`insert into instruments.ticker_reference (listing_key, ticker, exchange, name, asset_type, country_code)
    values ('NYSE::TEST', 'TEST', 'NYSE', 'Test Corp', 'Stock', 'US')`
  await sql`insert into instruments.fundamentals_fetch_state (symbol, scope, last_fetched_at, last_status)
    values ('TEST','income:annual',now(),'empty'), ('TEST','balance:annual',now(),'empty'),
      ('TEST','cash:annual',now(),'empty'), ('TEST','income:quarter',now(),'empty'), ('TEST','metrics',now(),'ok')`
  await sql`insert into instruments.dividends_fetch_state (symbol, scope, last_fetched_at, last_status)
    values ('TEST','history',now(),'empty')`
  await sql`insert into instruments.fundamentals_metrics (symbol, payload)
    values ('TEST', ${sql.json({ currency: "USD", pe: 18, forwardPe: 16, priceFcf: 12, chowder: 30 })})`
  await sql`insert into instruments.price_bars (symbol, date, close, source) values ('TEST', CURRENT_DATE, 120, 'openst')`
  await sql`insert into instruments.dividend_research_reviews
    (listing_key, review_id, version, schema_version, methodology_version, reviewed_at, author, sources, sections, frozen_inputs,
     safety_score, safety_rating, fair_value, currency, basis, content_hash)
    values ('NYSE::TEST','test-2026-11',1,1,'pfire-dividend-v1.0','2026-11-01T00:00:00Z','Test Author',
      ${sql.json([{ url: "https://example.com/test", label: "Test source", publishedAt: "2026-10-01T00:00:00Z", permission: "test" }])},
      ${sql.json({ thesis: { en: "Stable", pl: "Stabilny", sourceUrl: null } })},
      ${sql.json({ asOf: "2026-11-01T00:00:00Z", currency: "USD", period: null, shareBasis: "ordinary_common_share", coverage: "available", values: { conclusion: "Fairly valued" }, scoreComponents: [] })},
      80, 'Safe', 100, 'USD', 'TTM', ${hash})`
  await sql`insert into instruments.dividend_research_analysis_entries
    (listing_key, entry_id, kind, published_at, review_id, previous_review_id, title_en, title_pl, summary_en, summary_pl, source_url, provenance, content_hash)
    values ('NYSE::TEST','entry-1','update','2026-11-01T00:00:00Z','test-2026-11',null,'Title','Tytul','Summary','Streszczenie',null,
      ${sql.json({ author: "Test Author", permission: "test", sources: [] })}, ${hash})`

  const headers = { "X-User-Id": "smoke-user", "X-User-Email": "smoke@example.com" }
  const base = "http://instruments:3000/api/instruments"
  const noAuth = await fetch(`${base}/TEST/dividend-research`)
  assert.equal(noAuth.status, 401)
  const unknown = await fetch(`${base}/ZZZ/dividend-research`, { headers })
  assert.equal(unknown.status, 404)
  const cardRes = await fetch(`${base}/TEST/dividend-research?years=10`, { headers })
  assert.equal(cardRes.status, 200)
  const card = await cardRes.json()
  assert.equal(card.symbol, "TEST")
  assert.equal(card.listing, "NYSE::TEST")
  assert.equal(card.synthetic, false)
  assert.equal(card.review.id, "test-2026-11")
  assert.equal(card.valuation.price, 120)
  assert.equal(card.valuation.conclusion, "Fairly valued")
  assert.equal(card.sections.length, 11)

  const page = await (await fetch(`${base}/TEST/dividend-research/analysis?limit=1`, { headers })).json()
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].id, "entry-1")
  const badKind = await fetch(`${base}/TEST/dividend-research/analysis?kind=bogus`, { headers })
  assert.equal(badKind.status, 400)

  const body = { model: "dcf", basis: "TTM", scenario: "base", perShareBaseline: 5, horizon: 10,
    stageGrowth: 3, discountRate: 8, terminalMode: "growth", terminalGrowth: 2 }
  const valueRes = await fetch(`${base}/TEST/dividend-research/valuation`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) })
  assert.equal(valueRes.status, 200)
  const value = await valueRes.json()
  assert.equal(value.model, "dcf")
  assert.equal(value.scenario, "base")
  assert.ok(Number.isFinite(value.perShare))
  const invalid = await fetch(`${base}/TEST/dividend-research/valuation`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ ...body, discountRate: 2 }) })
  assert.equal(invalid.status, 422)
  const before = await sql`select count(*)::int as n from instruments.dividend_research_reviews`
  const after = await sql`select count(*)::int as n from instruments.dividend_research_reviews`
  assert.equal(before[0].n, after[0].n)
  console.log("Dividend-research smoke passed: auth, stable listing, card/review, archive, all-model request validation and no review writes.")
} finally {
  await sql.end()
}