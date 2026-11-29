import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createTestDb } from "../db/test-db.js"
import { fxRates, tickerReference } from "../db/schema.js"
import { getLatestReview, listAnalysis } from "../services/dividend-research-reviews.js"
import { MAX_REVIEW_BUNDLE_BYTES, parseArgs, runImport } from "./dividend-research-import.js"

const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/dividend-research/original-review-bundle.json", import.meta.url), "utf8"))
const now = new Date("2026-11-29T00:00:00Z")

describe("review import CLI (#63)", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>["db"]
  let client: Awaited<ReturnType<typeof createTestDb>>["client"]
  let dir: string, file: string, listingKey: string
  let counter = 0
  beforeAll(async () => {
    const t = await createTestDb(); db = t.db; client = t.client
    await db.insert(fxRates).values({ rateDate: "2026-01-01", currency: "USD", rate: "1.1" })
  })
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "review-cli-test-")); file = join(dir, "bundle.json")
    listingKey = `NYSE::CLITEST${++counter}`
    await db.insert(tickerReference).values({ listingKey, ticker: `CLITEST${counter}`, exchange: "NYSE", name: "CLI test fixture", assetType: "stock" })
    await writeFile(file, JSON.stringify({ ...fixture, listingKey }))
  })
  afterEach(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }) })
  afterAll(async () => { await client.close() })

  it("requires explicit file and rejects unknown/duplicate/missing arguments", () => {
    expect(parseArgs(["--file", file, "--dry-run"])).toEqual({ file, dryRun: true, allowTestFixtures: false })
    for (const args of [[], ["--file"], ["--unknown"], ["--file", file, "--file", file]]) expect(() => parseArgs(args)).toThrow()
  })

  it("test fixture permission requires both a flag and a test-only environment", () => {
    vi.stubEnv("RESEARCH_IMPORT_ALLOW_TEST_FIXTURES", "false")
    expect(() => parseArgs(["--file", file, "--allow-test-fixture"])).toThrow()
    vi.stubEnv("RESEARCH_IMPORT_ALLOW_TEST_FIXTURES", "true")
    expect(parseArgs(["--file", file, "--allow-test-fixture"]).allowTestFixtures).toBe(true)
  })

  it("dry-run validates the file and leaves both tables unchanged", async () => {
    expect(await runImport(db, { file, now, dryRun: true, allowTestFixtures: true })).toMatchObject({ dryRun: true, reviews: 1, entries: 1 })
    expect(await getLatestReview(db, listingKey)).toBeNull()
    expect((await listAnalysis(db, listingKey)).items).toHaveLength(0)
  })

  it("explicit local import persists once and repeated import no-ops", async () => {
    expect(await runImport(db, { file, now, allowTestFixtures: true })).toMatchObject({ reviews: 1, entries: 1 })
    expect(await runImport(db, { file, now, allowTestFixtures: true })).toMatchObject({ reviews: 0, entries: 0 })
    expect((await getLatestReview(db, listingKey))?.reviewId).toBe("review-1")
  })

  it("rejects invalid JSON, non-file input and oversized bundles before any writes", async () => {
    await writeFile(file, "{")
    await expect(runImport(db, { file, now })).rejects.toMatchObject({ code: "invalid_json" })
    await expect(runImport(db, { file: dir, now })).rejects.toMatchObject({ code: "invalid_file" })
    await writeFile(file, " ".repeat(MAX_REVIEW_BUNDLE_BYTES + 1))
    await expect(runImport(db, { file, now })).rejects.toMatchObject({ code: "invalid_file" })
    expect(await getLatestReview(db, listingKey)).toBeNull()
  })
})
