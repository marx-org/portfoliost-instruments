import { readFileSync } from "node:fs"
import { beforeAll, beforeEach, afterAll, describe, expect, it } from "vitest"
import { createTestDb } from "../db/test-db.js"
import { exchangeReference, fundamentalsMetrics, fxRates, tickerReference } from "../db/schema.js"
import { canonicalJson, getLatestReview, getReview, importReviewBundle, listAnalysis, validateBundle } from "./dividend-research-reviews.js"

const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/dividend-research/original-review-bundle.json", import.meta.url), "utf8"))
const now = new Date("2026-11-29T00:00:00Z")
const options = { now, allowTestFixtures: true }

describe("immutable bilingual review import/read service (#63)", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>["db"]
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]
  let listingKey: string
  let counter = 0
  beforeAll(async () => {
    const t = await createTestDb(); db = t.db; client = t.client
    await db.insert(fxRates).values({ rateDate: "2026-01-01", currency: "USD", rate: "1.1" })
  })
  beforeEach(async () => {
    listingKey = `NYSE::REVIEWTEST${++counter}`
    await db.insert(tickerReference).values({ listingKey, ticker: `REVIEWTEST${counter}`, exchange: "NYSE", name: "Original local test issuer", assetType: "stock" })
  })
  afterAll(async () => { await client.close() })
  const bundle = () => ({ ...structuredClone(fixture), listingKey })

  it("imports original bilingual review/archive with native units and frozen provenance", async () => {
    expect(await importReviewBundle(db, bundle(), options)).toEqual({ dryRun: false, listingKey, reviews: 1, entries: 1 })
    const r = await getLatestReview(db, listingKey)
    expect(r?.fairValue).toBe("20.00000000")
    expect(r?.currency).toBe("USD")
    expect(r?.sections.thesis).toMatchObject({ en: fixture.review.sections.thesis.en, pl: fixture.review.sections.thesis.pl })
    expect(r?.frozenInputs.synthetic).toBe(true)
    expect((await listAnalysis(db, listingKey)).items[0].titlePl).toBe(fixture.analysis[0].title.pl)
  })

  it("dry-run fully validates but writes no review/archive rows", async () => {
    expect(await importReviewBundle(db, bundle(), { ...options, dryRun: true })).toMatchObject({ dryRun: true, reviews: 1, entries: 1 })
    expect(await getLatestReview(db, listingKey)).toBeNull()
    expect((await listAnalysis(db, listingKey)).items).toEqual([])
  })

  it("identical repeated import no-ops; object key order does not change content identity", async () => {
    const b = bundle()
    await importReviewBundle(db, b, options)
    const reordered = JSON.parse(canonicalJson(b))
    expect(await importReviewBundle(db, reordered, options)).toMatchObject({ reviews: 0, entries: 0 })
    expect((await listAnalysis(db, listingKey)).items).toHaveLength(1)
  })

  it("refuses to overwrite the same review id or reuse a version", async () => {
    const b = bundle(); await importReviewBundle(db, b, options)
    b.review.author = "Changed author"
    await expect(importReviewBundle(db, b, options)).rejects.toMatchObject({ code: "immutable_conflict" })
    expect((await getReview(db, listingKey, "review-1"))?.author).toBe(fixture.review.author)
    b.review.reviewId = "different-id"
    await expect(importReviewBundle(db, b, options)).rejects.toMatchObject({ code: "immutable_conflict" })
  })

  it("new immutable version references the prior review and preserves the old snapshot", async () => {
    const b = bundle(); await importReviewBundle(db, b, options)
    b.review.reviewId = "review-2"; b.review.version = 2
    b.review.previousReviewId = "review-1"; b.review.reviewedAt = "2026-02-10T00:00:00Z"
    b.review.fairValue = 30
    b.analysis[0].entryId = "entry-2"; b.analysis[0].reviewId = "review-2"
    b.analysis[0].previousReviewId = "review-1"; b.analysis[0].kind = "update"
    b.analysis[0].publishedAt = "2026-02-11T00:00:00Z"
    await importReviewBundle(db, b, options)
    expect((await getLatestReview(db, listingKey))?.reviewId).toBe("review-2")
    expect((await getReview(db, listingKey, "review-1"))?.fairValue).toBe("20.00000000")
  })

  it("adding archive entries does not change an existing review content hash", async () => {
    const b = bundle(); await importReviewBundle(db, b, options)
    b.analysis[0].entryId = "entry-2"
    expect(await importReviewBundle(db, b, options)).toMatchObject({ reviews: 0, entries: 1 })
  })

  it("changed archive content is refused atomically with a proposed new review", async () => {
    const b = bundle(); await importReviewBundle(db, b, options)
    b.review.reviewId = "review-2"; b.review.version = 2; b.review.reviewedAt = "2026-01-11T00:00:00Z"
    b.analysis[0].title.pl = "Zmieniona notatka"
    await expect(importReviewBundle(db, b, options)).rejects.toMatchObject({ code: "immutable_conflict" })
    expect(await getReview(db, listingKey, "review-2")).toBeNull()
  })

  it("rejects unsafe URLs, markup, missing PL, non-finite and out-of-bounds opinions", () => {
    for (const mutate of [
      (b: typeof fixture) => { b.review.sources[0].url = "javascript:alert(1)" },
      (b: typeof fixture) => { b.review.sources[0].url = "https://user:secret@example.com/" },
      (b: typeof fixture) => { b.review.sections.thesis.pl = "" },
      (b: typeof fixture) => { b.review.sections.thesis.en = "<script>alert(1)</script>" },
      (b: typeof fixture) => { b.review.safetyScore = Infinity },
      (b: typeof fixture) => { b.review.safetyScore = -1 },
      (b: typeof fixture) => { b.review.frozenInputs.scoreComponents[0].score = 101 },
    ]) {
      const b = bundle(); mutate(b)
      expect(() => validateBundle(b, now)).toThrow()
    }
  })

  it("invalid translations roll back every proposed publication", async () => {
    const b = bundle(); b.analysis[0].summary.pl = " "
    await expect(importReviewBundle(db, b, options)).rejects.toMatchObject({ code: "invalid_bundle" })
    expect(await getLatestReview(db, listingKey)).toBeNull()
    expect((await listAnalysis(db, listingKey)).items).toHaveLength(0)
  })

  it("rejects future/non-UTC/source-after-review and incompatible periods/bases", () => {
    for (const mutate of [
      (b: typeof fixture) => { b.review.reviewedAt = "2027-01-01T00:00:00Z" },
      (b: typeof fixture) => { b.review.reviewedAt = "2026-01-10T00:00:00+01:00" },
      (b: typeof fixture) => { b.review.sources[0].publishedAt = "2026-02-01T00:00:00Z" },
      (b: typeof fixture) => { b.review.frozenInputs.period.start = "2026-01-01" },
      (b: typeof fixture) => { b.review.frozenInputs.currency = "EUR" },
      (b: typeof fixture) => { b.review.frozenInputs.shareBasis = null },
    ]) { const b = bundle(); mutate(b); expect(() => validateBundle(b, now)).toThrow() }
  })

  it("refuses unknown listing/currency without provider walks or writes", async () => {
    const b = bundle(); b.listingKey = "NYSE::UNKNOWN"
    await expect(importReviewBundle(db, b, options)).rejects.toMatchObject({ code: "unknown_listing" })
    b.listingKey = listingKey; b.review.currency = b.review.frozenInputs.currency = "XYZ"
    await expect(importReviewBundle(db, b, options)).rejects.toMatchObject({ code: "unknown_currency" })
    expect(await getLatestReview(db, listingKey)).toBeNull()
  })

  it("uses exact listing symbol for stored native currency, not another venue's ticker", async () => {
    await db.insert(exchangeReference).values({ exchangeCode: "XETRA", yahooSuffix: "DE" }).onConflictDoNothing()
    const symbol = `REVIEWTEST${counter}`
    await db.insert(tickerReference).values({ listingKey: `XETRA::${symbol}`, ticker: symbol, exchange: "XETRA", name: "Other venue", assetType: "stock" })
    await db.insert(fundamentalsMetrics).values({ symbol, payload: { currency: "USD" } })
    await db.insert(fundamentalsMetrics).values({ symbol: `${symbol}.DE`, payload: { currency: "EUR" } })
    const b = bundle(); b.listingKey = `XETRA::${symbol}`
    await expect(importReviewBundle(db, b, options)).rejects.toMatchObject({ code: "invalid_basis" })
    b.review.currency = b.review.frozenInputs.currency = "EUR"
    expect(await importReviewBundle(db, b, options)).toMatchObject({ reviews: 1 })
  })

  it("requires date/permission attribution for section and archive source links", () => {
    const b = bundle(); b.review.sections.thesis.sourceUrl = "https://example.com/uncited"
    expect(() => validateBundle(b, now)).toThrow()
    b.review.sections.thesis.sourceUrl = null; b.analysis[0].sourceUrl = "https://example.com/uncited"
    expect(() => validateBundle(b, now)).toThrow()
  })

  it("cross-listing/current/prior references and duplicate entry ids are refused", async () => {
    const b = bundle(); b.review.previousReviewId = "missing-review"
    await expect(importReviewBundle(db, b, options)).rejects.toMatchObject({ code: "invalid_reference" })
    b.review.previousReviewId = null; b.analysis[0].reviewId = "missing-review"
    await expect(importReviewBundle(db, b, options)).rejects.toMatchObject({ code: "invalid_reference" })
    b.analysis[0].reviewId = "review-1"; b.analysis.push(b.analysis[0])
    await expect(importReviewBundle(db, b, options)).rejects.toMatchObject({ code: "duplicate_entry" })
    expect(await getLatestReview(db, listingKey)).toBeNull()
  })

  it("test fixtures are refused unless explicitly permitted", async () => {
    await expect(importReviewBundle(db, bundle(), { now })).rejects.toMatchObject({ code: "synthetic_forbidden" })
    expect(await getLatestReview(db, listingKey)).toBeNull()
  })

  it("archive can publish an independent original note without a review", async () => {
    const b = bundle(); b.review = null; b.analysis[0].reviewId = null
    await importReviewBundle(db, b, options)
    expect(await getLatestReview(db, listingKey)).toBeNull()
    expect((await listAnalysis(db, listingKey)).items[0].reviewId).toBeNull()
  })

  it("cursor pages have deterministic date/id ordering and listing/filter isolation", async () => {
    const b = bundle()
    b.analysis = ["entry-c", "entry-a", "entry-b"].map((entryId) => ({ ...b.analysis[0], entryId }))
    await importReviewBundle(db, b, options)
    const p1 = await listAnalysis(db, listingKey, { limit: 2, kind: "note" })
    expect(p1.items.map((r) => r.entryId)).toEqual(["entry-a", "entry-b"])
    const p2 = await listAnalysis(db, listingKey, { limit: 2, kind: "note", cursor: p1.nextCursor! })
    expect(p2.items.map((r) => r.entryId)).toEqual(["entry-c"])
    expect(p2.nextCursor).toBeNull()
    await expect(listAnalysis(db, "XETRA::TEST", { kind: "note", cursor: p1.nextCursor! })).rejects.toMatchObject({ code: "invalid_cursor" })
    await expect(listAnalysis(db, listingKey, { kind: "update", cursor: p1.nextCursor! })).rejects.toMatchObject({ code: "invalid_cursor" })
    expect((await listAnalysis(db, listingKey, { kind: "update" })).items).toHaveLength(0)
    await expect(listAnalysis(db, listingKey, { limit: 0 })).rejects.toMatchObject({ code: "invalid_limit" })
  })
})
