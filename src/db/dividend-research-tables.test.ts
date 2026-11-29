import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createTestDb } from "./test-db.js"
import { dividendResearchAnalysisEntries as entries, dividendResearchReviews as reviews, tickerReference } from "./schema.js"

/** All DDL is replayed from the real journal on fresh PGlite, never inline test DDL. */
describe("immutable dividend review/archive tables (#62)", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>["db"]
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]
  let sequence = 0

  beforeAll(async () => {
    const test = await createTestDb()
    db = test.db
    client = test.client
    await db.insert(tickerReference).values([
      { listingKey: "NYSE::TEST", ticker: "TEST", exchange: "NYSE", name: "Test issuer", assetType: "stock" },
      { listingKey: "XETRA::TEST", ticker: "TEST", exchange: "XETRA", name: "Test issuer", assetType: "stock" },
    ])
  })
  afterAll(async () => { await client.close() })

  function review(overrides: Partial<typeof reviews.$inferInsert> = {}): typeof reviews.$inferInsert {
    sequence++
    return {
      listingKey: "NYSE::TEST",
      reviewId: `review-${sequence}`,
      version: sequence,
      schemaVersion: 1,
      methodologyVersion: "pfire-dividend-v1.0",
      reviewedAt: new Date("2026-01-01T00:00:00Z"),
      author: "Original test author",
      sources: [{ url: "https://example.com/filing", publishedAt: "2025-12-01T00:00:00Z", permission: "original test fixture" }],
      sections: { thesis: { en: "Original test thesis", pl: "Oryginalna teza testowa" } },
      frozenInputs: { asOf: "2025-12-31", currency: "USD", coverage: "partial" },
      contentHash: "a".repeat(64),
      ...overrides,
    }
  }

  function entry(overrides: Partial<typeof entries.$inferInsert> = {}): typeof entries.$inferInsert {
    sequence++
    return {
      listingKey: "NYSE::TEST",
      entryId: `entry-${sequence}`,
      kind: "note",
      publishedAt: new Date("2026-02-01T00:00:00Z"),
      titleEn: "Original test note",
      titlePl: "Oryginalna notatka testowa",
      summaryEn: "Original test summary",
      summaryPl: "Oryginalne podsumowanie testowe",
      provenance: { author: "Original test author", permission: "original test fixture" },
      contentHash: "b".repeat(64),
      ...overrides,
    }
  }

  async function rejected(promise: PromiseLike<unknown>, expectedCode: string) {
    try {
      await promise
      expect.fail("Database accepted an invalid publication")
    } catch (error) {
      const e = error as { code?: string; cause?: { code?: string } }
      expect(e.cause?.code ?? e.code).toBe(expectedCode)
    }
  }

  it("adds only review/archive tables through the real journal and seeds no rows", async () => {
    const found = await db.execute<{ name: string }>(sql`
      select table_name as name from information_schema.tables
      where table_schema = 'instruments' and table_name like 'dividend_research_%'
      order by table_name
    `)
    expect(found.rows.map((r) => r.name)).toEqual(["dividend_research_analysis_entries", "dividend_research_reviews"])
    expect(await db.select().from(reviews)).toHaveLength(0)
    expect(await db.select().from(entries)).toHaveLength(0)
  })

  it("keeps absent opinions/basis as null, not zero", async () => {
    const input = review()
    await db.insert(reviews).values(input)
    const [stored] = await db.select().from(reviews).where(eq(reviews.reviewId, input.reviewId))
    expect(stored.safetyScore).toBeNull()
    expect(stored.fairValue).toBeNull()
    expect(stored.currency).toBeNull()
    expect(stored.basis).toBeNull()
    expect(stored.previousReviewId).toBeNull()
    expect(stored.reviewedAt.toISOString()).toBe("2026-01-01T00:00:00.000Z")
    expect(stored.createdAt).toBeInstanceOf(Date)
    expect(stored.frozenInputs).toEqual(input.frozenInputs)
  })

  it("permits the same review id/version in different listings, not within one", async () => {
    const first = review()
    await db.insert(reviews).values(first)
    await db.insert(reviews).values({ ...first, listingKey: "XETRA::TEST" })
    expect(await db.select().from(reviews).where(eq(reviews.reviewId, first.reviewId))).toHaveLength(2)
    await rejected(db.insert(reviews).values(first), "23505")
    await rejected(db.insert(reviews).values(review({ version: first.version })), "23505")
  })

  it("requires an existing exact listing", async () => {
    await rejected(db.insert(reviews).values(review({ listingKey: "LSE::UNKNOWN" })), "23503")
    await rejected(db.insert(entries).values(entry({ listingKey: "LSE::UNKNOWN" })), "23503")
  })

  it("accepts an earlier same-listing predecessor and blocks cross-listing links", async () => {
    const first = review()
    await db.insert(reviews).values(first)
    const next = review({ previousReviewId: first.reviewId, reviewedAt: new Date("2026-02-01T00:00:00Z") })
    await db.insert(reviews).values(next)
    await rejected(db.insert(reviews).values(review({
      listingKey: "XETRA::TEST", previousReviewId: next.reviewId, reviewedAt: new Date("2026-03-01T00:00:00Z"),
    })), "23503")
  })

  it("rejects a same/newer predecessor date, non-increasing version and cyclic reference", async () => {
    const first = review()
    await db.insert(reviews).values(first)
    await rejected(db.insert(reviews).values(review({ previousReviewId: first.reviewId })), "23514")
    await rejected(db.insert(reviews).values(review({ previousReviewId: first.reviewId,
      version: first.version - 1, reviewedAt: new Date("2026-02-01T00:00:00Z"),
    })), "23514")
    const self = review()
    await rejected(db.insert(reviews).values({ ...self, previousReviewId: self.reviewId }), "23503")
  })

  it("supports idempotent same-key inserts without allowing an overwrite", async () => {
    const first = review()
    await db.insert(reviews).values(first)
    await db.insert(reviews).values(first).onConflictDoNothing()
    expect(await db.select().from(reviews).where(eq(reviews.reviewId, first.reviewId))).toHaveLength(1)
    await rejected(db.insert(reviews).values({ ...first, author: "Changed author" }).onConflictDoUpdate({
      target: [reviews.listingKey, reviews.reviewId], set: { author: "Changed author" },
    }), "23514")
  })

  it("rejects UPDATE/DELETE/TRUNCATE of published reviews, including a no-op update", async () => {
    const first = review()
    await db.insert(reviews).values(first)
    await rejected(db.update(reviews).set({ author: first.author }).where(eq(reviews.reviewId, first.reviewId)), "23514")
    await rejected(db.delete(reviews).where(eq(reviews.reviewId, first.reviewId)), "23514")
    await rejected(db.execute(sql`truncate instruments.dividend_research_reviews cascade`), "23514")
    expect(await db.select().from(reviews).where(eq(reviews.reviewId, first.reviewId))).toHaveLength(1)
  })

  it("requires finite fair value with native currency and explicit basis", async () => {
    await rejected(db.insert(reviews).values(review({ fairValue: "100" })), "23514")
    await rejected(db.insert(reviews).values(review({ fairValue: "100", currency: "USD", basis: " " })), "23514")
    await rejected(db.insert(reviews).values(review({ fairValue: "NaN", currency: "USD", basis: "TTM" })), "23514")
    const input = review({ fairValue: "0", currency: "USD", basis: "TTM", safetyScore: "0" })
    await db.insert(reviews).values(input)
    const [stored] = await db.select().from(reviews).where(eq(reviews.reviewId, input.reviewId))
    expect(stored.fairValue).toBe("0.00000000")
    expect(stored.safetyScore).toBe("0.00")
  })

  it("bounds safety score and validates versions, currency, attribution and content hash", async () => {
    for (const overrides of [
      { safetyScore: "-1" }, { safetyScore: "101" }, { safetyScore: "NaN" },
      { version: 0 }, { schemaVersion: 0 }, { currency: "usd" },
      { author: " " }, { methodologyVersion: " " }, { contentHash: "x".repeat(64) },
    ]) {
      await rejected(db.insert(reviews).values(review(overrides)), "23514")
    }
  })

  it("requires structured frozen evidence, section prose and nonempty source citations", async () => {
    await rejected(db.insert(reviews).values(review({ frozenInputs: [] as unknown as Record<string, unknown> })), "23514")
    await rejected(db.insert(reviews).values(review({ sections: [] as unknown as Record<string, unknown> })), "23514")
    await rejected(db.insert(reviews).values(review({ sources: [] })), "23514")
  })

  it("allows original standalone notes with null review/source URL", async () => {
    const input = entry()
    await db.insert(entries).values(input)
    const [stored] = await db.select().from(entries).where(eq(entries.entryId, input.entryId))
    expect(stored.reviewId).toBeNull()
    expect(stored.previousReviewId).toBeNull()
    expect(stored.sourceUrl).toBeNull()
    expect(stored.titlePl).toBe(input.titlePl)
  })

  it("scopes both current and previous archive review references to the listing", async () => {
    const first = review()
    await db.insert(reviews).values(first)
    const next = review({ previousReviewId: first.reviewId, reviewedAt: new Date("2026-02-01T00:00:00Z") })
    await db.insert(reviews).values(next)
    await db.insert(entries).values(entry({ kind: "update", reviewId: next.reviewId, previousReviewId: first.reviewId }))
    await rejected(db.insert(entries).values(entry({ listingKey: "XETRA::TEST", reviewId: next.reviewId })), "23503")
    await rejected(db.insert(entries).values(entry({ previousReviewId: first.reviewId })), "23514")
    await rejected(db.insert(entries).values(entry({ reviewId: first.reviewId, previousReviewId: first.reviewId })), "23514")
  })

  it("rejects unknown kinds and one-language publications", async () => {
    await rejected(db.insert(entries).values(entry({ kind: "newsletter" })), "23514")
    for (const key of ["titleEn", "titlePl", "summaryEn", "summaryPl"] as const) {
      await rejected(db.insert(entries).values(entry({ [key]: " " })), "23514")
    }
  })

  it("rejects UPDATE/DELETE/TRUNCATE and changed upserts of archive publications", async () => {
    const input = entry()
    await db.insert(entries).values(input)
    await db.insert(entries).values(input).onConflictDoNothing()
    await rejected(db.update(entries).set({ titleEn: "Changed" }).where(eq(entries.entryId, input.entryId)), "23514")
    await rejected(db.delete(entries).where(eq(entries.entryId, input.entryId)), "23514")
    await rejected(db.execute(sql`truncate instruments.dividend_research_analysis_entries`), "23514")
  })

  it("creates indexes for latest review and listing/kind archive pages", async () => {
    const result = await db.execute<{ indexname: string }>(sql`
      select indexname from pg_indexes where schemaname = 'instruments'
      and tablename in ('dividend_research_reviews', 'dividend_research_analysis_entries')
    `)
    expect(result.rows.map((r) => r.indexname)).toEqual(expect.arrayContaining([
      "dividend_reviews_listing_version_uidx", "dividend_reviews_listing_date_idx",
      "dividend_analysis_listing_date_idx", "dividend_analysis_listing_kind_date_idx",
    ]))
  })

  it("records meaningful PostgreSQL table and column comments on every new field", async () => {
    const result = await db.execute<{ table_name: string; column_name: string; description: string | null }>(sql`
      select c.relname as table_name, a.attname as column_name, col_description(c.oid, a.attnum) as description
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      where n.nspname = 'instruments'
      and c.relname in ('dividend_research_reviews', 'dividend_research_analysis_entries')
    `)
    expect(result.rows).toHaveLength(32)
    for (const row of result.rows) {
      expect(row.description?.length, `${row.table_name}.${row.column_name}`).toBeGreaterThan(20)
    }
    const tables = await db.execute<{ description: string | null }>(sql`
      select obj_description(c.oid, 'pg_class') as description
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'instruments'
      and c.relname in ('dividend_research_reviews', 'dividend_research_analysis_entries')
    `)
    expect(tables.rows).toHaveLength(2)
    for (const row of tables.rows) expect(row.description).toContain("immutable")
  })
})
