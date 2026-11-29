// #62: read-only checks against a fresh, isolated Compose database after boot migration.
// Mounted by compose.schema-test.yml; not copied into the production module image.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import postgres from "postgres"

const db = postgres(process.env.DATABASE_URL, { max: 1 })
try {
  const health = await fetch("http://instruments:3000/health")
  assert.equal(health.status, 200)

  const journal = JSON.parse(readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8"))
  const [applied] = await db`select count(*)::int as count from drizzle_instruments.__drizzle_migrations`
  assert.equal(applied.count, journal.entries.length, "Runtime must replay the entire real journal")

  const [reviews] = await db`select count(*)::int as count from instruments.dividend_research_reviews`
  const [entries] = await db`select count(*)::int as count from instruments.dividend_research_analysis_entries`
  assert.equal(reviews.count, 0, "No review seed may run at boot")
  assert.equal(entries.count, 0, "No archive seed may run at boot")

  const columns = await db`
    select c.relname, a.attname, col_description(c.oid, a.attnum) as description
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where n.nspname = 'instruments'
    and c.relname in ('dividend_research_reviews', 'dividend_research_analysis_entries')
  `
  assert.equal(columns.length, 32)
  for (const c of columns) assert.ok(c.description?.length > 20, `${c.relname}.${c.attname}: description missing`)

  const triggers = await db`
    select tgname from pg_trigger where not tgisinternal
    and tgrelid in ('instruments.dividend_research_reviews'::regclass,
                   'instruments.dividend_research_analysis_entries'::regclass)
  `
  assert.deepEqual(triggers.map((t) => t.tgname).sort(), [
    "dividend_analysis_immutable", "dividend_analysis_no_truncate",
    "dividend_reviews_immutable", "dividend_reviews_no_truncate", "dividend_reviews_predecessor",
  ])
  console.log(`Schema smoke passed: ${applied.count} journal entries, 32 comments, immutable review/archive tables, no seeds.`)
} finally {
  await db.end()
}
