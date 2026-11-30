# Dividend-research endpoints (#68)

`src/routes/dividend-research.ts` mounts three authenticated operations inside
the existing instruments router:

- `GET /api/instruments/:symbol/dividend-research?years=5|10|15|20&reviewId=…`
- `GET /api/instruments/:symbol/dividend-research/analysis?kind=…&cursor=…&limit=…`
- `POST /api/instruments/:symbol/dividend-research/valuation`

`serviceOrUserMiddleware` still guards every route. Existing dividends,
fundamentals, calendar and price endpoints are unchanged.

## One coherent card

`assembleDividendResearch` resolves a stable `exchange::ticker` listing from
`ticker_reference`; an unknown route symbol is 404. It then performs one bounded
read per source through the existing stores:

- annual income/balance/cash and quarterly income via `loadStatementsThrough`;
- dividends via `loadDividendsThrough` and the canonical row reader;
- metrics via `loadMetricsThrough`;
- the latest stored price bar;
- the requested/latest immutable review and one archive page.

A failed non-404 source degrades to an empty/partial section; it never becomes
synthetic data. A warm second request does not repeat a successful provider
walk. The card keeps listing identity, section availability, coverage,
key figures, charts, authored review, algorithmic valuation evidence and
provenance separate. A known issuer with no review returns a partial card, a
non-equity returns `not_applicable` sections, and an unknown listing stays 404.

The review is mapped from the immutable DAO without rewriting it. Authored
conclusion/safety fields come only from the review; P/E, forward P/E, price/FCF,
Chowder and quality are calculated/stored evidence. `valuation.conclusion` and
`valuation.safetyRating` are not interchangeable.

## Archive

`listAnalysis` supplies deterministic `(publishedAt desc, entryId asc)` pages.
The cursor is scoped to listing + kind, and invalid kind/cursor/limit are 400.
The response keeps the contract item shape and adds the original EN/PL title and
summary fields for the bilingual UI.

## Ephemeral valuation

The POST body is the generated request shape. The service adds only the stored
listing/currency/share basis and a user-source label; it does not persist the
forecast, presets or result. DCF/DDM delegate to #66; P/E, P/S and the
discounted-earnings proxy use #67. Invalid method/basis combinations,
non-positive baselines, `r <= g`, malformed vectors and min>max presets return
422 with field errors. A missing stored share basis or native currency is also
422 rather than a guessed denominator.

The result keeps model value, undiscounted price CAGR, upside and
margin-of-safety separate, and includes PV components and provenance. No review
or analysis row is written.

## Verification

`src/routes/dividend-research.test.ts` uses PGlite with seeded reference,
statement, dividend, price, review and archive rows. It covers auth, unknown
listing, range/review validation, card shape, no-review/non-equity behavior,
archive pagination/filtering, all five model families, 422 cases, source
degradation, warm reads and unchanged review/archive counts.

```sh
NODE_AUTH_TOKEN="$(gh auth token)" npm run test:dividend-research
docker compose -p pfire-instruments-dividend-research-test -f compose.dividend-research-test.yml down
```

The isolated Compose smoke builds the real image, seeds only the disposable
PostgreSQL test database, and calls the real HTTP app for auth/card/archive/
valuation plus a no-write assertion. It uses no production data or secrets.