import type { Hono } from "hono"
import { z } from "zod"
import { openApi } from "hono-zod-openapi"
import { getDb } from "../db/index.js"
import { DividendResearchError, assembleDividendResearch, calculateDividendValuation, getDividendResearchAnalysis } from "../services/dividend-research.js"
import { ReviewBundleError, type AnalysisKind } from "../services/dividend-research-reviews.js"
import { ValuationInputError } from "../services/dividend-valuation.js"

const ErrorSchema = z.object({ error: z.string(), message: z.string() })
const ValidationErrorSchema = z.object({ errors: z.array(z.string()) })
const CardSchema = z.looseObject({ symbol: z.string() })
const PageSchema = z.looseObject({ items: z.array(z.looseObject({ id: z.string() })) })
const ResultSchema = z.looseObject({ model: z.string(), scenario: z.string() })
const UNAUTHORIZED = { description: "Unauthorized", content: { "application/json": { schema: ErrorSchema } } } as const
const BAD_REQUEST = { description: "Bad request", content: { "application/json": { schema: ErrorSchema } } } as const
const NOT_FOUND = { description: "Not found", content: { "application/json": { schema: ErrorSchema } } } as const
const UPSTREAM = { description: "Upstream provider error", content: { "application/json": { schema: ErrorSchema } } } as const
const INVALID = { description: "Invalid scenario", content: { "application/json": { schema: ValidationErrorSchema } } } as const

function failure(c: any, e: unknown) {
  if (e instanceof DividendResearchError) {
    if (e.status === 422) return c.json({ errors: [e.message] }, 422)
    return c.json({ error: e.status === 404 ? "NotFound" : "BadRequest", message: e.message }, e.status as any)
  }
  if (e instanceof ReviewBundleError) return c.json({ error: "BadRequest", message: e.message }, 400)
  if (e instanceof ValuationInputError) return c.json({ errors: [e.message] }, 422)
  return c.json({ error: "BadGateway", message: String(e) }, 502)
}
function yearsParam(raw: string | undefined) {
  const value = raw === undefined ? 5 : Number(raw)
  if (![5, 10, 15, 20].includes(value)) throw new DividendResearchError("invalid_years", "years must be one of 5,10,15,20")
  return value as 5 | 10 | 15 | 20
}
function kindParam(raw: string | undefined): AnalysisKind | undefined {
  if (raw === undefined || raw === "") return undefined
  if (!["update", "deep-dive", "mention", "note"].includes(raw)) throw new DividendResearchError("invalid_kind", "invalid kind")
  return raw as AnalysisKind
}
function limitParam(raw: string | undefined) {
  const value = raw === undefined ? 20 : Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > 100) throw new DividendResearchError("invalid_limit", "limit must be 1..100")
  return value
}

/** Mounted inside createInstrumentsRoutes, so serviceOrUserMiddleware applies. */
export function registerDividendResearchRoutes(instruments: Hono) {
  instruments.get(
    "/:symbol/dividend-research",
    openApi({
      tags: ["Instruments"], summary: "Dividend research card (review-aware)", operationId: "getDividendResearch",
      parameters: [
        { name: "years", in: "query", schema: { type: "integer", enum: [5, 10, 15, 20], default: 5 } },
        { name: "reviewId", in: "query", schema: { type: "string" } },
      ],
      responses: { 200: { description: "Dividend research card", content: { "application/json": { schema: CardSchema } } },
        400: BAD_REQUEST, 401: UNAUTHORIZED, 404: NOT_FOUND, 502: UPSTREAM },
    }),
    async (c) => {
      try {
        const card = await assembleDividendResearch(getDb(), c.req.param("symbol"), {
          years: yearsParam(c.req.query("years")), reviewId: c.req.query("reviewId") ?? null,
        })
        return c.json(card)
      } catch (e) { return failure(c, e) }
    },
  )

  instruments.get(
    "/:symbol/dividend-research/analysis",
    openApi({
      tags: ["Instruments"], summary: "Dividend research analysis archive (cursor paginated)", operationId: "getDividendResearchAnalysis",
      parameters: [
        { name: "kind", in: "query", schema: { type: "string", enum: ["update", "deep-dive", "mention", "note"] } },
        { name: "cursor", in: "query", schema: { type: "string" } },
        { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
      ],
      responses: { 200: { description: "Analysis archive page", content: { "application/json": { schema: PageSchema } } },
        400: BAD_REQUEST, 401: UNAUTHORIZED, 404: NOT_FOUND, 502: UPSTREAM },
    }),
    async (c) => {
      try {
        const page = await getDividendResearchAnalysis(getDb(), c.req.param("symbol"), {
          kind: kindParam(c.req.query("kind")), cursor: c.req.query("cursor") || undefined, limit: limitParam(c.req.query("limit")),
        })
        return c.json(page)
      } catch (e) { return failure(c, e) }
    },
  )

  instruments.post(
    "/:symbol/dividend-research/valuation",
    openApi({
      tags: ["Instruments"], summary: "Original DCF/DDM/earnings/P-E/P-S scenario result (ephemeral)", operationId: "calculateDividendValuation",
      requestBody: { required: true, content: { "application/json": { schema: z.looseObject({}) } } },
      responses: { 200: { description: "Scenario result", content: { "application/json": { schema: ResultSchema } } },
        400: BAD_REQUEST, 401: UNAUTHORIZED, 404: NOT_FOUND, 422: INVALID, 502: UPSTREAM },
    }),
    async (c) => {
      let body: unknown
      try { body = await c.req.json() } catch { return c.json({ errors: ["Invalid JSON"] }, 422) }
      try {
        return c.json(await calculateDividendValuation(getDb(), c.req.param("symbol"), body))
      } catch (e) { return failure(c, e) }
    },
  )
}