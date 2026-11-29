import { createHash } from "node:crypto"
import { and, asc, desc, eq, lt, or, gt, sql } from "drizzle-orm"
import { z } from "zod"
import type { DB } from "../db/index.js"
import { curatedListingOverrides, dividendResearchAnalysisEntries as entries, dividendResearchReviews as reviews, exchangeReference, fundamentalsMetrics, tickerReference } from "../db/schema.js"
import { toReferenceSearchResponse } from "../adapters/translate.js"
import { availableCurrencyCodes } from "./currency-registry.js"
import { DIVIDEND_METHODOLOGY } from "./dividend-research-methodology.js"

export { DIVIDEND_METHODOLOGY } from "./dividend-research-methodology.js"
export class ReviewBundleError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = "ReviewBundleError" }
}

const text = z.string().min(1).max(20_000).refine((v) => v.trim().length > 0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v), "Plain nonempty text required")
  .refine((v) => !/<\/?[a-z][^>]*>/i.test(v), "Published prose must be plain text, not HTML")
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
const utc = z.iso.datetime().refine((v) => v.endsWith("Z"), "UTC Z timestamp required")
const currency = z.string().regex(/^[A-Z]{3}$/)
const sourceUrl = z.string().max(2048).refine((v) => {
  if (v !== v.trim() || /[\u0000-\u0020\u007f]/.test(v)) return false
  try { const u = new URL(v); return ["https:", "http:"].includes(u.protocol) && !u.username && !u.password }
  catch { return false }
}, "Absolute HTTP(S) URL without credentials required")
const citation = z.strictObject({ url: sourceUrl, label: text, publishedAt: utc, permission: text })
const bilingual = z.strictObject({ en: text, pl: text })
const prose = bilingual.extend({ sourceUrl: sourceUrl.nullable().default(null) })
const period = z.strictObject({ start: z.iso.date(), end: z.iso.date(), label: text }).refine((v) => v.start <= v.end, "Period start exceeds end")
const sectionNames = z.enum(["snapshot", "what-changed", "financial-overview", "company-profile", "dividend-policy", "quarter", "thesis", "risks", "valuation", "conclusion"])
const reviewSchema = z.strictObject({
  reviewId: id,
  version: z.number().int().positive(),
  previousReviewId: id.nullable().default(null),
  reviewedAt: utc,
  author: text,
  sources: z.array(citation).min(1).max(100),
  sections: z.partialRecord(sectionNames, prose),
  frozenInputs: z.strictObject({
    asOf: utc,
    currency: currency.nullable(),
    period: period.nullable(),
    shareBasis: text.nullable(),
    coverage: z.enum(["available", "partial", "unavailable"]),
    values: z.record(z.string().max(128), z.json()),
    scoreComponents: z.array(z.strictObject({ name: text, score: z.number().min(0).max(100).nullable(), weight: z.number().min(0).max(1) })).max(20).default([]),
  }),
  safetyScore: z.number().min(0).max(100).nullable().default(null),
  safetyRating: text.nullable().default(null),
  fairValue: z.number().min(-1e19).max(1e19).nullable().default(null),
  currency: currency.nullable().default(null),
  basis: text.nullable().default(null),
})
export const analysisKindSchema = z.enum(["update", "deep-dive", "mention", "note"])
const entrySchema = z.strictObject({
  entryId: id,
  kind: analysisKindSchema,
  publishedAt: utc,
  reviewId: id.nullable().default(null),
  previousReviewId: id.nullable().default(null),
  title: bilingual,
  summary: bilingual,
  sourceUrl: sourceUrl.nullable().default(null),
  provenance: z.strictObject({ author: text, permission: text, sources: z.array(citation).max(100) }),
})

/** Operator CLI bundle format; not a handwritten duplicate of an HTTP response. */
export const reviewBundleSchema = z.strictObject({
  schemaVersion: z.literal(1),
  methodologyVersion: z.literal(DIVIDEND_METHODOLOGY),
  listingKey: z.string().min(1).max(256),
  synthetic: z.boolean().default(false),
  review: reviewSchema.nullable(),
  analysis: z.array(entrySchema).max(100),
})
export type ReviewBundle = z.infer<typeof reviewBundleSchema>
export type AnalysisKind = z.infer<typeof analysisKindSchema>

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`
  return JSON.stringify(value)
}
const hash = (v: unknown) => createHash("sha256").update(canonicalJson(v)).digest("hex")
const before = (date: string, limit: string) => new Date(date).getTime() <= new Date(limit).getTime()

export function validateBundle(raw: unknown, now = new Date()): ReviewBundle {
  const result = reviewBundleSchema.safeParse(raw)
  if (!result.success) throw new ReviewBundleError("invalid_bundle", result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "))
  const bundle = result.data
  if (!bundle.review && !bundle.analysis.length) throw new ReviewBundleError("empty_bundle", "Nothing to publish")
  const r = bundle.review
  if (r) {
    if (!before(r.reviewedAt, now.toISOString()) || !before(r.frozenInputs.asOf, r.reviewedAt)) throw new ReviewBundleError("invalid_date", "Review/input date is in the future")
    if (r.sources.some((s) => !before(s.publishedAt, r.reviewedAt))) throw new ReviewBundleError("invalid_date", "Review cites a source published later")
    const cited = new Set(r.sources.map((s) => s.url))
    if (Object.values(r.sections).some((s) => s?.sourceUrl && !cited.has(s.sourceUrl))) throw new ReviewBundleError("invalid_source", "Section source must have dated permission attribution")
    if (r.previousReviewId === r.reviewId) throw new ReviewBundleError("invalid_reference", "A review cannot precede itself")
    if (r.fairValue !== null && (!r.currency || !r.basis || !r.frozenInputs.shareBasis || r.currency !== r.frozenInputs.currency)) throw new ReviewBundleError("invalid_basis", "Fair value needs matching native currency and explicit share/valuation basis")
    if (r.frozenInputs.scoreComponents.reduce((sum, c) => sum + c.weight, 0) > 1 + 1e-8) throw new ReviewBundleError("invalid_components", "Component weights exceed one")
  }
  const ids = new Set<string>()
  for (const e of bundle.analysis) {
    if (ids.has(e.entryId)) throw new ReviewBundleError("duplicate_entry", "Duplicate archive entry id")
    ids.add(e.entryId)
    if (!before(e.publishedAt, now.toISOString()) || e.provenance.sources.some((s) => !before(s.publishedAt, e.publishedAt))) throw new ReviewBundleError("invalid_date", "Archive/source publication date is in the future")
    if (e.sourceUrl && !e.provenance.sources.some((s) => s.url === e.sourceUrl)) throw new ReviewBundleError("invalid_source", "Archive source must have dated permission attribution")
    if (e.previousReviewId && (!e.reviewId || e.previousReviewId === e.reviewId)) throw new ReviewBundleError("invalid_reference", "Archive predecessor requires a distinct current review")
  }
  return bundle
}

export async function getReview(db: DB, listingKey: string, reviewId: string) {
  const [row] = await db.select().from(reviews).where(and(eq(reviews.listingKey, listingKey), eq(reviews.reviewId, reviewId)))
  return (row as typeof reviews.$inferSelect | undefined) ?? null
}
export async function getLatestReview(db: DB, listingKey: string) {
  const [row] = await db.select().from(reviews).where(eq(reviews.listingKey, listingKey)).orderBy(desc(reviews.reviewedAt), asc(reviews.reviewId)).limit(1)
  return (row as typeof reviews.$inferSelect | undefined) ?? null
}

const cursorSchema = z.strictObject({ listingKey: z.string(), kind: analysisKindSchema.nullable(), date: utc, id })
export async function listAnalysis(db: DB, listingKey: string, opts: { kind?: AnalysisKind; cursor?: string; limit?: number } = {}) {
  const limit = opts.limit ?? 20
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ReviewBundleError("invalid_limit", "Limit must be 1..100")
  if (opts.kind) analysisKindSchema.parse(opts.kind)
  let boundary: z.infer<typeof cursorSchema> | null = null
  if (opts.cursor) {
    try {
      if (opts.cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(opts.cursor)) throw new Error("invalid")
      boundary = cursorSchema.parse(JSON.parse(Buffer.from(opts.cursor, "base64url").toString("utf8")))
      if (boundary.listingKey !== listingKey || boundary.kind !== (opts.kind ?? null)) throw new Error("scope")
    } catch { throw new ReviewBundleError("invalid_cursor", "Cursor must match the listing and filter") }
  }
  const conditions = [eq(entries.listingKey, listingKey)]
  if (opts.kind) conditions.push(eq(entries.kind, opts.kind))
  if (boundary) conditions.push(or(lt(entries.publishedAt, new Date(boundary.date)), and(eq(entries.publishedAt, new Date(boundary.date)), gt(entries.entryId, boundary.id)))!)
  const all = await db.select().from(entries).where(and(...conditions)).orderBy(desc(entries.publishedAt), asc(entries.entryId)).limit(limit + 1) as typeof entries.$inferSelect[]
  const items = all.slice(0, limit)
  const last = items.at(-1)
  const nextCursor = all.length > limit && last ? Buffer.from(JSON.stringify({ listingKey, kind: opts.kind ?? null, date: last.publishedAt.toISOString(), id: last.entryId })).toString("base64url") : null
  return { items, nextCursor }
}

/** Validate everything before the atomic insert; no provider/URL fetch and no overwrite. */
export async function importReviewBundle(db: DB, raw: unknown, options: { dryRun?: boolean; now?: Date; allowTestFixtures?: boolean } = {}) {
  const b = validateBundle(raw, options.now)
  if (b.synthetic && !options.allowTestFixtures) throw new ReviewBundleError("synthetic_forbidden", "Test bundles require explicit test-only permission")
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '15s'`)
    await tx.execute(sql`set local lock_timeout = '5s'`)
    const [listing] = await tx.select().from(tickerReference).where(eq(tickerReference.listingKey, b.listingKey))
    if (!listing) throw new ReviewBundleError("unknown_listing", "Listing must exist in ticker_reference")
    const currencies = new Set(await availableCurrencyCodes(tx))
    for (const code of [b.review?.currency, b.review?.frozenInputs.currency]) {
      if (code && !currencies.has(code)) throw new ReviewBundleError("unknown_currency", "Currency is absent from the shared registry")
    }
    const [override] = await tx.select({ currency: curatedListingOverrides.quoteCurrency }).from(curatedListingOverrides).where(eq(curatedListingOverrides.listingKey, b.listingKey))
    // Use only existing facts, never call providers during an operator import.
    const [venue] = await tx.select({ yahooSuffix: exchangeReference.yahooSuffix }).from(exchangeReference).where(eq(exchangeReference.exchangeCode, listing.exchange))
    const symbol = venue ? toReferenceSearchResponse([{ ...listing, yahooSuffix: venue.yahooSuffix }]).results?.[0]?.symbol : null
    const [metrics] = symbol ? await tx.select({ payload: fundamentalsMetrics.payload }).from(fundamentalsMetrics).where(eq(fundamentalsMetrics.symbol, symbol)) : []
    const native = override?.currency ?? (metrics?.payload as Record<string, unknown> | undefined)?.currency
    if (typeof native === "string" && b.review?.currency && b.review.currency !== native) throw new ReviewBundleError("invalid_basis", "Review currency contradicts stored native listing currency")
    const r = b.review
    const metadata = { schemaVersion: b.schemaVersion, methodologyVersion: b.methodologyVersion, listingKey: b.listingKey, synthetic: b.synthetic }
    const reviewHash = r ? hash({ ...metadata, review: r }) : null
    const existing = r ? await getReview(tx, b.listingKey, r.reviewId) : null
    if (existing && existing.contentHash !== reviewHash) throw new ReviewBundleError("immutable_conflict", "Changed review requires a new id/version")
    if (r && !existing) {
      const [version] = await tx.select({ id: reviews.reviewId }).from(reviews).where(and(eq(reviews.listingKey, b.listingKey), eq(reviews.version, r.version)))
      if (version) throw new ReviewBundleError("immutable_conflict", "Version already belongs to another review")
      if (r.previousReviewId) {
        const previous = await getReview(tx, b.listingKey, r.previousReviewId)
        if (!previous || previous.version >= r.version || previous.reviewedAt >= new Date(r.reviewedAt)) throw new ReviewBundleError("invalid_reference", "Predecessor must be an earlier same-listing review")
      }
    }
    const readReference = async (ref: string | null) => r && ref === r.reviewId ? { reviewedAt: new Date(r.reviewedAt) } : ref ? await getReview(tx, b.listingKey, ref) : null
    const planned = []
    for (const e of b.analysis) {
      const current = await readReference(e.reviewId)
      const previous = await readReference(e.previousReviewId)
      if ((e.reviewId && !current) || (e.previousReviewId && !previous) ||
          (current && current.reviewedAt > new Date(e.publishedAt)) ||
          (previous && current && previous.reviewedAt >= current.reviewedAt)) throw new ReviewBundleError("invalid_reference", "Archive review references must exist in this listing and precede publication")
      const contentHash = hash({ ...metadata, entry: e })
      const [old] = await tx.select().from(entries).where(and(eq(entries.listingKey, b.listingKey), eq(entries.entryId, e.entryId)))
      if (old && old.contentHash !== contentHash) throw new ReviewBundleError("immutable_conflict", "Changed archive entry requires a new id")
      planned.push({ entry: e, contentHash, exists: Boolean(old) })
    }
    let reviewsWritten = 0
    let entriesWritten = 0
    if (!options.dryRun) {
      if (r && !existing) {
        const written = await tx.insert(reviews).values({ listingKey: b.listingKey, reviewId: r.reviewId, version: r.version, previousReviewId: r.previousReviewId,
          schemaVersion: b.schemaVersion, methodologyVersion: b.methodologyVersion, reviewedAt: new Date(r.reviewedAt), author: r.author,
          sources: r.sources, sections: r.sections, frozenInputs: { ...r.frozenInputs, synthetic: b.synthetic },
          safetyScore: r.safetyScore === null ? null : String(r.safetyScore), safetyRating: r.safetyRating,
          fairValue: r.fairValue === null ? null : String(r.fairValue), currency: r.currency, basis: r.basis, contentHash: reviewHash!,
        }).onConflictDoNothing().returning({ id: reviews.reviewId })
        reviewsWritten = written.length
        const inserted = await getReview(tx, b.listingKey, r.reviewId)
        if (inserted?.contentHash !== reviewHash) throw new ReviewBundleError("immutable_conflict", "Concurrent publication conflicted")
      }
      for (const { entry: e, contentHash, exists } of planned) {
        if (exists) continue
        const written = await tx.insert(entries).values({ listingKey: b.listingKey, entryId: e.entryId, kind: e.kind, publishedAt: new Date(e.publishedAt),
          reviewId: e.reviewId, previousReviewId: e.previousReviewId, titleEn: e.title.en, titlePl: e.title.pl,
          summaryEn: e.summary.en, summaryPl: e.summary.pl, sourceUrl: e.sourceUrl, provenance: { ...e.provenance, synthetic: b.synthetic }, contentHash,
        }).onConflictDoNothing().returning({ id: entries.entryId })
        entriesWritten += written.length
        const [inserted] = await tx.select({ hash: entries.contentHash }).from(entries).where(and(eq(entries.listingKey, b.listingKey), eq(entries.entryId, e.entryId)))
        if (inserted?.hash !== contentHash) throw new ReviewBundleError("immutable_conflict", "Concurrent archive publication conflicted")
      }
    }
    return { dryRun: Boolean(options.dryRun), listingKey: b.listingKey,
      reviews: options.dryRun ? (r && !existing ? 1 : 0) : reviewsWritten,
      entries: options.dryRun ? planned.filter((p) => !p.exists).length : entriesWritten }
  })
}
