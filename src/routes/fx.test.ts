import { describe, expect, it, vi } from "vitest"
import { Hono } from "hono"
import { sql } from "drizzle-orm"
import { createFxRoutes } from "./fx.js"
import { createTestDb } from "../db/test-db.js"
import { clearFxRateMemo } from "../db/fx-rates.js"
import type { DB } from "../db/index.js"

const USER_HEADERS = { "X-User-Id": "user-1", "X-User-Email": "t@example.com" }

function appWithDb(db: DB) {
  const a = new Hono()
  a.route("/api", createFxRoutes(db))
  return a
}

async function withFxDb(fn: (app: Hono) => Promise<void>) {
  const t = await createTestDb()
  await t.db.execute(sql.raw(`
    INSERT INTO instruments.fx_rates (rate_date, currency, rate, source) VALUES
      ('2026-09-16', 'PLN', 4.0000000000, 'ecb'),
      ('2026-09-16', 'USD', 4.3000000000, 'ecb'),
      ('2026-09-16', 'GBP', 0.8500000000, 'ecb'),
      ('2026-09-17', 'PLN', 4.1000000000, 'ecb'),
      ('2026-09-17', 'USD', 4.2000000000, 'ecb');
  `))
  try {
    await fn(appWithDb(t.db))
  } finally {
    await t.client.close()
  }
}

describe("GET /api/currencies (moved from wallets, plan §48.3)", () => {
  it("lists the fx_rates currencies + EUR with catalog metadata, no auth", async () => {
    await withFxDb(async (app) => {
      const res = await app.request("/api/currencies")
      expect(res.status).toBe(200)
      const body = (await res.json()) as { currencies: Array<{ code: string; name: string; minorUnits: number }> }
      const codes = body.currencies.map((c) => c.code)
      expect(codes).toEqual(expect.arrayContaining(["EUR", "PLN", "USD", "GBP"]))
      const usd = body.currencies.find((c) => c.code === "USD")!
      expect(usd.name).toBe("US Dollar")
      expect(usd.minorUnits).toBe(2)
    })
  })
})

describe("GET /api/internal/fx-rates (moved from wallets, plan §48.3)", () => {
  it("resolves a dated pair rate", async () => {
    await withFxDb(async (app) => {
      const res = await app.request("/api/internal/fx-rates?from=PLN&to=USD&date=2026-09-16", {
        headers: USER_HEADERS,
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { rate: number; asOf: string }
      expect(body.rate).toBeCloseTo(4.3 / 4.0, 8)
      expect(body.asOf).toBe("2026-09-16")
    })
  })

  it("carries forward over dates without rows", async () => {
    await withFxDb(async (app) => {
      const res = await app.request("/api/internal/fx-rates?from=PLN&to=USD&date=2026-09-20", {
        headers: USER_HEADERS,
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { rate: number; asOf: string }
      expect(body.rate).toBeCloseTo(4.2 / 4.1, 8)
      expect(body.asOf).toBe("2026-09-17")
    })
  })

  it("404s when nothing exists on or before the date", async () => {
    await withFxDb(async (app) => {
      const res = await app.request("/api/internal/fx-rates?from=PLN&to=USD&date=1990-01-01", {
        headers: USER_HEADERS,
      })
      expect(res.status).toBe(404)
    })
  })

  it("rejects malformed codes with 422", async () => {
    await withFxDb(async (app) => {
      const res = await app.request("/api/internal/fx-rates?from=PL&to=USD", {
        headers: USER_HEADERS,
      })
      expect(res.status).toBe(422)
    })
  })

  it("requires a user identity", async () => {
    await withFxDb(async (app) => {
      const res = await app.request("/api/internal/fx-rates?from=PLN&to=USD")
      expect(res.status).toBe(401)
    })
  })
})

describe("GET /api/internal/fx-rates — memoized day tables", () => {
  async function seeded() {
    const t = await createTestDb()
    await t.db.execute(sql.raw(`
      INSERT INTO instruments.fx_rates (rate_date, currency, rate, source) VALUES
        ('2026-09-16', 'PLN', 4.0000000000, 'ecb'),
        ('2026-09-16', 'USD', 4.3000000000, 'ecb'),
        ('2026-09-17', 'PLN', 4.1000000000, 'ecb'),
        ('2026-09-17', 'USD', 4.2000000000, 'ecb');
    `))
    return t
  }
  const get = (app: Hono, q: string) => app.request(`/api/internal/fx-rates?${q}`, { headers: USER_HEADERS })

  it("answers a repeated or overlapping lookup without touching the database again", async () => {
    const t = await seeded()
    try {
      const app = appWithDb(t.db)
      const first = await (await get(app, "from=PLN&to=USD&date=2026-09-16")).json()

      const exec = vi.spyOn(t.db, "execute")
      const again = await (await get(app, "from=PLN&to=USD&date=2026-09-16")).json()
      const otherPair = await (await get(app, "from=USD&to=PLN&date=2026-09-16")).json()
      expect(exec).not.toHaveBeenCalled()
      expect(again).toEqual(first)
      expect((otherPair as { rate: number }).rate).toBeCloseTo(4.0 / 4.3, 8)
    } finally {
      await t.client.close()
    }
  })

  it("serves concurrent identical lookups from one load", async () => {
    const t = await seeded()
    try {
      const app = appWithDb(t.db)
      const exec = vi.spyOn(t.db, "execute")
      const bodies = await Promise.all(
        Array.from({ length: 5 }, async () => (await get(app, "from=PLN&to=USD&date=2026-09-16")).json()),
      )
      expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1)
      expect(exec).toHaveBeenCalledTimes(2) // the data bounds + the year's tables
    } finally {
      await t.client.close()
    }
  })

  it("different days of one year cost no further queries, and the walk-back crosses year ends like the database does", async () => {
    const t = await createTestDb()
    try {
      const rows: string[] = []
      for (let d = 1; d <= 12; d++) {
        const day = String(d).padStart(2, "0")
        rows.push(`('2025-12-${day}', 'PLN', ${4 + d / 100}, 'ecb'), ('2025-12-${day}', 'USD', ${1 + d / 100}, 'ecb')`)
      }
      rows.push(`('2026-01-02', 'PLN', 4.5, 'ecb'), ('2026-01-02', 'USD', 1.2, 'ecb')`)
      rows.push(`('2026-01-05', 'PLN', 4.6, 'ecb')`) // USD missing: the walk-back must reach 2026-01-02
      await t.db.execute(sql.raw(`INSERT INTO instruments.fx_rates (rate_date, currency, rate, source) VALUES ${rows.join(",")};`))
      const app = appWithDb(t.db)

      const viaMemo = async (q: string) => (await (await get(app, q)).json()) as { rate: number; asOf: string }
      const first = await viaMemo("from=PLN&to=USD&date=2026-01-06")
      expect(first.asOf).toBe("2026-01-02")
      expect(first.rate).toBeCloseTo(1.2 / 4.5, 8)

      const exec = vi.spyOn(t.db, "execute")
      const sameYear = await viaMemo("from=PLN&to=USD&date=2026-01-03")
      expect(sameYear.asOf).toBe("2026-01-02")
      const crossYear = await viaMemo("from=PLN&to=USD&date=2025-12-31")
      expect(crossYear.asOf).toBe("2025-12-12")
      expect(crossYear.rate).toBeCloseTo(1.12 / 4.12, 8)
      expect(exec).not.toHaveBeenCalled() // 2026 and 2025 were both loaded by the first walk-back
      exec.mockRestore()

      // a date before any data and one far in the future behave like the database path
      expect((await get(app, "from=PLN&to=USD&date=1990-01-01")).status).toBe(404)
      expect((await viaMemo("from=PLN&to=USD&date=2099-01-01")).asOf).toBe("2026-01-02")
    } finally {
      await t.client.close()
    }
  })

  it("picks up a newly imported rate once the memo expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const t = await seeded()
    try {
      const app = appWithDb(t.db)
      const before = (await (await get(app, "from=PLN&to=USD&date=2026-09-20")).json()) as { asOf: string }
      expect(before.asOf).toBe("2026-09-17")

      await t.db.execute(sql.raw(`
        INSERT INTO instruments.fx_rates (rate_date, currency, rate, source) VALUES
          ('2026-09-18', 'PLN', 4.5000000000, 'ecb'),
          ('2026-09-18', 'USD', 4.4000000000, 'ecb');
      `))
      const stale = (await (await get(app, "from=PLN&to=USD&date=2026-09-20")).json()) as { asOf: string }
      expect(stale.asOf).toBe("2026-09-17") // inside the TTL: the memo still answers

      vi.setSystemTime(Date.now() + 11 * 60 * 1000)
      const fresh = (await (await get(app, "from=PLN&to=USD&date=2026-09-20")).json()) as { rate: number; asOf: string }
      expect(fresh.asOf).toBe("2026-09-18")
      expect(fresh.rate).toBeCloseTo(4.4 / 4.5, 8)

      clearFxRateMemo(t.db)
    } finally {
      vi.useRealTimers()
      await t.client.close()
    }
  })

  it("keeps 404 and 422 behaviour, and does not memoize a failed load", async () => {
    const t = await seeded()
    try {
      const app = appWithDb(t.db)
      expect((await get(app, "from=PLN&to=USD&date=1990-01-01")).status).toBe(404)
      expect((await get(app, "from=PL&to=USD")).status).toBe(422)

      const exec = vi.spyOn(t.db, "execute").mockRejectedValueOnce(new Error("db down"))
      const failed = await get(app, "from=PLN&to=USD&date=2026-09-16")
      expect(failed.status).toBe(500)
      exec.mockRestore()
      expect((await get(app, "from=PLN&to=USD&date=2026-09-16")).status).toBe(200)
    } finally {
      await t.client.close()
    }
  })
})

describe("GET /api/fx/latest (SPA dialog rate, moved from wallets)", () => {
  it("resolves the same pair semantics as the internal route", async () => {
    await withFxDb(async (app) => {
      const res = await app.request("/api/fx/latest?from=USD&to=PLN", { headers: USER_HEADERS })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { rate: number; asOf: string }
      expect(body.rate).toBeCloseTo(4.1 / 4.2, 8) // latest table on/before today
      expect(body.asOf).toBe("2026-09-17")
    })
  })
})

describe("GET /api/admin/fx-rates (D47 listing, moved from wallets)", () => {
  it("pages the EUR-quoted rows with filters", async () => {
    await withFxDb(async (app) => {
      const res = await app.request("/api/admin/fx-rates?per_page=3&quote_currency=PLN", {
        headers: USER_HEADERS,
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        items: Array<{ date: string; baseCurrency: string; quoteCurrency: string; rate: number }>
        pagination: { total: number; page: number; per_page: number; total_pages: number }
      }
      expect(body.pagination.total).toBe(2)
      expect(body.items).toHaveLength(2)
      expect(body.items.every((i) => i.baseCurrency === "EUR" && i.quoteCurrency === "PLN")).toBe(true)

      const eurBase = await app.request("/api/admin/fx-rates?base_currency=USD", { headers: USER_HEADERS })
      expect((await eurBase.json()).items).toHaveLength(0)
    })
  })
})
