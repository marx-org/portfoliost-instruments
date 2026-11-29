// Original fixture setup and real CLI proof on isolated tmpfs PostgreSQL only.
// Mounted by test Compose, never copied into the production image or run at boot.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync, unlinkSync } from "node:fs"
import postgres from "postgres"

assert.equal(process.env.RESEARCH_IMPORT_ALLOW_TEST_FIXTURES, "true")
const file = "/app/test/fixtures/dividend-research/original-review-bundle.json"
const fixture = JSON.parse(readFileSync(file, "utf8"))
const db = postgres(process.env.DATABASE_URL, { max: 1 })
function cli(dryRun = false, path = file) {
  return JSON.parse(execFileSync("node", ["dist/scripts/dividend-research-import.js", "--file", path, "--allow-test-fixture", ...(dryRun ? ["--dry-run"] : [])], { encoding: "utf8" }))
}
try {
  // Test-only prerequisite facts, not demo holdings or module boot seeds.
  await db`insert into instruments.ticker_reference (listing_key,ticker,exchange,name,asset_type)
           values (${fixture.listingKey}, 'REVIEWTEST', 'NYSE', 'Original local test issuer', 'stock')`
  await db`insert into instruments.fx_rates (rate_date,currency,rate,source)
           values ('2026-01-01','USD',1.1,'original-local-test')`
  assert.deepEqual(cli(true), { dryRun: true, listingKey: fixture.listingKey, reviews: 1, entries: 1 })
  const [empty] = await db`select count(*)::int as count from instruments.dividend_research_reviews`
  assert.equal(empty.count, 0)
  assert.deepEqual(cli(), { dryRun: false, listingKey: fixture.listingKey, reviews: 1, entries: 1 })
  assert.deepEqual(cli(), { dryRun: false, listingKey: fixture.listingKey, reviews: 0, entries: 0 })
  const [stored] = await db`select title_pl from instruments.dividend_research_analysis_entries`
  assert.equal(stored.title_pl, fixture.analysis[0].title.pl)
  const badFile = "/tmp/changed-review.json"
  try {
    const changed = structuredClone(fixture); changed.review.author = "Changed same-id publication"
    writeFileSync(badFile, JSON.stringify(changed))
    assert.throws(() => cli(false, badFile))
  } finally { unlinkSync(badFile) }
  const [unchanged] = await db`select author from instruments.dividend_research_reviews`
  assert.equal(unchanged.author, fixture.review.author)
  console.log("Review import smoke passed: real CLI dry-run, apply, repeat no-op, immutable refusal and Polish read-back.")
} finally { await db.end() }
