# Canonical dividend research datasets (#64)

`src/services/dividend-research-series.ts` implements the dataset boundary from
[pfire-dividend-v1.0](https://github.com/marx-org/pfire-docs/blob/main/docs/proposals/dividend-research-methodology.md).
It is independent from legacy `DividendsData`/fundamentals response translation:
the old endpoints are unchanged. Metrics/scoring and HTTP aggregation belong to
later backend tasks. No new database, migration, provider route or production
fixture is introduced.

## Financial trends

`buildFinancialTrendDatasets` consumes stored annual statement rows and produces
the six panels: revenue, FCF payout %, EPS vs generic FCF/share, cash allocation,
period-end shares and equity/cash/long-term debt. Every point retains source
field, provider, fiscal/year-ended basis, native currency, publication/fetch date
and missing-data reason. These are internal datasets, not duplicate HTTP types.

- Statement `periodEnd` is the join key. FCF/share requires exact compatible
  annual reporting dates and matched diluted weighted-average shares, not array
  position or a calendar-quarter coincidence.
- Period-end ordinary shares are not substituted with weighted-average shares.
  Long-term debt is not substituted with total debt. Gross repurchases are not
  net issuance or financing cash flow.
- Audited negative outflow fields become expenditure magnitudes once; raw FCF
  losses remain negative. Positive values in a known negative-outflow field are
  refused, not blindly passed through `abs()`. Reported generic FCF is never
  relabelled FCFE.
- Known provider base units or explicitly attributed scale/currency evidence
  normalize money and share counts once. EPS scale and total-money scale are
  separate. Trading currency does not fill an unknown statement currency.
  Unknown currency stays partial, never USD by default; cross-currency/FX
  conversion remains the shared conversion layer's responsibility.
- `selectCoveredYears` distinguishes consecutive range slots from observed
  `coveredYears`. Missing slots carry nulls, not zeros or fabricated reports.
  FY labels require source fiscal metadata; otherwise retain year-ended dates.
  Future filings and non-finite arithmetic cannot become known values.

## Dividend lineage and year/YTD series

`loadResearchDatasetInputs` uses the existing #51/#71 read-through stores and
cachest adapters. It reads the persisted raw dividend payload after refresh;
`dividendObservation` does **not** inherit the old ex-date-inferred paid status
or default regular type as evidence. Only explicit source lineage establishes
paid/declared/predicted and regular/special; other rows remain unclassified.

`buildDividendYearSeries` uses known payment dates in explicit fiscal intervals
or clearly labelled UTC calendar years. Regular/special/unknown and
paid/declared/predicted remain separate. Missing payment dates stay unassigned;
forecasts without amounts remain null. A future forecast period is not YTD.
Current incomplete periods are YTD and excluded from complete-period statistics.

Paid annual DPS is normalized to period-end shares using an evidenced split
history, not summed across incompatible pre/post-split share units. Unknown
adjustment prevents a complete DPS total. An observed total without complete
coverage is partial. A covered zero requires explicit attributed complete
paid/type/currency/share coverage; an empty provider
list does not create one. Missing/unknown dates, status, type, amount or currency
cannot turn into a true regular-zero observation. Coverage is an explicit input,
not inferred from first/last dates or a row count.

## Historical paid regular yield

`buildHistoricalYieldSeries` requires comparable prices, paid regular dividends,
attributed complete coverage and evidenced split/knowledge basis. It uses the
calendar-anniversary window `(t - 1 calendar year, t]`, not 365 fixed days.

- Prices are on/before t and at most seven calendar days old. Next-day prices
  and later announcements do not enter a result.
- Payment/type/status publication evidence is required; a later-known special
  classification cannot be silently excluded from an earlier numerator.
- Old raw DPS and carried-forward raw prices are both normalized through only
  splits effective by t. Already adjusted observations cannot be adjusted twice
  or matched to a future adjustment scale.
- Unknown adjustment/publication/coverage/currency or a total-return adjusted
  price yields an explicit unavailable result, not a fabricated history or zero.
  Existing raw provider/price coverage does not automatically satisfy these
  requirements. No five- or twenty-year history is promised by the builder.

## Verification and store persistence

`src/services/dividend-research-series.test.ts` has independent financial,
off-calendar payment, regular 1+2 / special 5, forecast-null, gap/zero, source,
split and no-look-ahead examples. PGlite uses the actual migration journal and
proves a warm read does not repeat dividend or statement upstream calls.

```sh
NODE_AUTH_TOKEN="$(gh auth token)" npm run test:datasets
```

This test uses only the isolated `pfire-instruments-dataset-test` Compose project,
tmpfs PostgreSQL and original raw HTTP fixtures on the approved cachest service
destination. It asserts three statement/one dividend cold walks, stops that
fixture edge, actually restarts Redis (run-id checked), then succeeds on warm
persisted reads with the edge still down. The harness removes the isolated
stack afterward. It proves module persistence, not new provider availability or
the real cachest implementation. No ports, shared stack, live provider network,
Top10 changes or production seeds are involved.
