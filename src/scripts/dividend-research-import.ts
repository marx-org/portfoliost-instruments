/** Explicit operator import (#63). No boot/HTTP/cron authoring or URL fetching. */
import { readFile, stat } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { closeDb, getDb, type DB } from "../db/index.js"
import { importReviewBundle, ReviewBundleError } from "../services/dividend-research-reviews.js"

export const MAX_REVIEW_BUNDLE_BYTES = 1_048_576
export function parseArgs(args: string[]) {
  let file: string | undefined
  let dryRun = false
  let allowTestFixtures = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--file" && !file && args[i + 1] && !args[i + 1].startsWith("--")) file = args[++i]
    else if (args[i] === "--dry-run") dryRun = true
    else if (args[i] === "--allow-test-fixture") allowTestFixtures = true
    else throw new ReviewBundleError("invalid_arguments", "Use --file <path> [--dry-run]; test fixture flag requires explicit test permission")
  }
  if (!file) throw new ReviewBundleError("invalid_arguments", "--file is required")
  if (allowTestFixtures && process.env.RESEARCH_IMPORT_ALLOW_TEST_FIXTURES !== "true") throw new ReviewBundleError("synthetic_forbidden", "Test fixture import is disabled in this environment")
  return { file, dryRun, allowTestFixtures }
}

export async function runImport(db: DB, options: { file: string; dryRun?: boolean; allowTestFixtures?: boolean; now?: Date }) {
  const path = resolve(options.file)
  const info = await stat(path)
  if (!info.isFile() || info.size > MAX_REVIEW_BUNDLE_BYTES) throw new ReviewBundleError("invalid_file", "Bundle must be a regular JSON file of at most 1 MiB")
  const data = await readFile(path, "utf8")
  if (Buffer.byteLength(data, "utf8") > MAX_REVIEW_BUNDLE_BYTES) throw new ReviewBundleError("invalid_file", "Bundle exceeds 1 MiB")
  let raw: unknown
  try { raw = JSON.parse(data) } catch { throw new ReviewBundleError("invalid_json", "Bundle is not valid JSON") }
  return importReviewBundle(db, raw, options)
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2))
    const result = await runImport(getDb(), options)
    console.log(JSON.stringify(result))
  } catch (error) {
    // Do not leak a DB connection string, SQL parameters or review prose.
    console.error(error instanceof ReviewBundleError ? `${error.code}: ${error.message}` : "review_import_failed: file/database operation failed")
    process.exitCode = 1
  } finally { await closeDb() }
}
