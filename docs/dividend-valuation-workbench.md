# Workbench scenario engine (#67)

`src/services/valuation-workbench.ts` adds the read-only workbench models after
the cash-flow DCF/DDM engine in `dividend-valuation.ts`. It does not fetch
providers, persist forecasts, modify a review or touch a portfolio ledger. The
generated HTTP mapping belongs to #68.

## Forecast grid and provenance

`buildForecastScenarios` takes an explicit baseline year, 1..30 horizon and one
explicit path per optimistic/base/pessimistic scenario. A path is either:

- revenue mode: prior revenue × (1 + revenue growth), net income = revenue ×
  margin, EPS = net income / diluted shares, sales/share = revenue / diluted
  shares; or
- EPS mode: prior EPS × (1 + EPS growth), with revenue/net income/sales per
  share left null rather than invented.

Growth, margin and share-count vectors must match the horizon exactly. Actual
rows are read-only history. For each projected year, cell precedence is
validated user override → evidenced analyst value → explicit model value.
`fieldSources` records the winning source per cell; the row `source` is the
highest-precedence source that contributed. Conflicting accounting inside one
override/analyst row is rejected. Missing analyst data never creates default
zero years.

## Models and formulas

Let `E_y` be forecast diluted EPS, `S_y` forecast sales/share, `d_y` the product
of annual discount factors and `M` the selected exit multiple.

| Method | Formula | Output meaning |
|---|---|---|
| `pe` | `P_N = E_N × PE_exit`; `V = P_N/d_N` | Exit-price P/E, not DCF |
| `ps` | `P_N = S_N × PS_exit`; `V = P_N/d_N` | Exit-price P/S; valid with negative EPS when sales are positive |
| `earnings` | `V = sum(E_y/d_y) + E_N × PE_exit/d_N` | Discounted-earnings proxy, not cash flow |
| `dcf` / `ddm` | delegated to #66 | Native FCFE/share or dividend model |

The annual flow, growth, discount factor and present value are disclosed for
every year. `terminalValueAtHorizon` is the undiscounted terminal/exit price;
`presentValueTerminal` is that value divided by `d_N`. `intrinsicValue` is the
model value used for comparison. For `pe`/`ps`, `presentValueFlows` is zero.

`calculatePriceReturn` uses the **undiscounted** future price and current
comparable price:

```
appreciation = 100 × (P_N/P_0 - 1)
CAGR         = 100 × ((P_N/P_0)^(1/N) - 1)
```

Dividends are never added. DCF/DDM label the result as terminal-price proxy
appreciation, excluding dividends. A non-positive current or future price makes
CAGR unavailable; signed downside is not clamped.

`calculateValueComparison` from #66 is reused for upside and margin of safety:
upside uses `(V-P)/P`, margin of safety uses `(V-P)/V`. Listing, currency,
share basis/date and quote time must reconcile; otherwise comparison is
unavailable rather than relabelled.

## Presets and bounds

`buildMultiplePresets` accepts historical quarter-end samples and/or explicit
consensus analyst inputs:

- Historical P/E or P/S requires at least 20 consecutive valid quarter-end
  samples. Price and denominator must be known at that date; the denominator
  must be positive. Q25/median/Q75 use the same linear quantile rule; the
  preset min/max are Q25/Q75 with source/date/coverage.
- Consensus requires at least three distinct analysts, the same horizon/basis,
  positive finite multiples and denominators, and dated denominator knowledge.
  A target price, when supplied, must equal the analyst multiple × denominator.
  A target alone is insufficient. Missing/incompatible consensus is absent.
- Custom presets remain explicit user input. Invalid min/max bounds are
  rejected.

For exit-price and discounted-earnings models, each valid preset produces
independent future-price and present-value bounds using the same terminal flow
and discount factor. Bounds are not recommendations.

## Verification

Focused tests use independent literal values: P/E EPS0=2, g=0, N=5, PE=10,
r=10% gives future price 20 and PV 12.41842646; P/S sales/share=5, PS=2 gives
10 and PV 6.20921323; discounted earnings gives 7.58157354 of flows plus
12.41842646 terminal PV. Forecast tests cover actual/analyst/model/override
precedence, per-year vectors, share changes, negative EPS with positive sales,
missing presets, invalid bounds and unchanged DCF/DDM/review data.

```sh
NODE_AUTH_TOKEN="$(gh auth token)" npm run test:workbench
docker compose -p pfire-instruments-workbench-test -f compose.schema-test.yml -f compose.workbench-test.yml down
```

The isolated real-image smoke mounts the original numeric checks outside the
production image and performs no provider, review, ledger or database write.