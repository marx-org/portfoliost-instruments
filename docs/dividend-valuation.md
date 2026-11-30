# Native per-share FCFE DCF and DDM (#66)

`src/services/dividend-valuation.ts` implements the accepted original
[pfire-dividend-v1.0](https://github.com/marx-org/pfire-docs/blob/main/docs/proposals/dividend-research-methodology.md)
cash-flow models. Functions are pure/read-only; they do not fetch providers,
modify a review, subtract debt, add buybacks or touch a portfolio ledger.
Endpoint aggregation and generated HTTP mapping belong to #68.

## Explicit model, basis and assumptions

`validateValuationScenario` validates the internal discriminated model schema:
listing, model/scenario, native currency/share basis/date, source attribution,
positive finite per-share baseline and annual assumptions. A generic FCF or EPS
baseline cannot be labelled FCFE by selecting DCF. A user may explicitly supply
a hypothetical FCFE/share value without pretending it was provider-sourced.
Provider baselines require evidenced coverage.

- DCF requires `cashFlowBasis=FCFE`; DDM requires paid-regular-TTM, confirmed
  forward-annual or explicitly custom-user dividend basis.
- Horizon is 1..30 whole annual steps after the valuation date. The baseline
  is not year 1 and does not contribute a year-0 cash flow. These step indexes
  are not invented fiscal forecast labels (the fiscal grid is a later task).
- Growth -100% < g <= 100%; discount 0% < r <= 100%; exit multiple 0 < M <=
  1000; terminal growth -100% < gT <= 20%, always with rT > gT.
- Scalar growth/discount inputs expand to N years; vectors must have exactly N
  entries. Discount factors are products of annual factors, not an average rate.
  Variable discount vectors require an explicit terminal rate for perpetuity.
- DCF supports multiple or perpetual-growth terminal value; DDM supports
  dividend perpetuity only. Unused/incompatible terminal assumptions are refused.
- Source/share dates cannot be in the future. Missing/non-finite/invalid inputs
  and non-finite computed results fail validation, not successful NaN/Infinity.
- Optimistic/base/pessimistic names are tags: identical assumptions yield
  identical values. No automatic ±10% baseline/growth factor is applied.

## Calculations and disclosure

Let F0 be FCFE/share or D0 dividend/share. For each annual step y:

```
flow_y = baseline * product(1 + growth_k), k=1..y
discount_y = product(1 + discount_k), k=1..y
PV_y = flow_y / discount_y
```

DCF terminal at N is FN*M or FN*(1+gT)/(rT-gT). DDM terminal at N is
DN*(1+gT)/(rT-gT). Native value is sum(PV_y) + terminal_N/discount_N.
Results retain every annual flow/rate/factor/PV, terminal value at horizon and
its PV, source/basis, assumptions, native currency/share unit and methodology id.
No intermediate display rounding is performed.

`calculateValueComparison` is separate. Market listing, native currency and
share basis/date must match; quote time must be valid, known and bounded. Missing
FX or ADR/split compatibility disables comparison, never relabels the value.
Difference = V-P; upside = (V-P)/P; margin of safety = (V-P)/V for V>0.
Negative comparisons are not clamped. No dividend-inclusive return or price
CAGR is fabricated from the discounted value gap.

`buildScenarioDefaults` autofills only an evidenced supported baseline with
source/currency/share metadata. Generic/unknown FCFE, a latest payment without
annual basis, gaps or unknown currency remain unavailable. The UI horizon is 5,
but discount/growth/terminal assumptions stay null and compute remains unavailable
until supplied. No financial forecasts or consensus are invented.

## Verification

Unit tests use literal independent #299 values: DDM 2/share, g=0, r=10% gives
20/share across horizons; DCF 10/share, N=2, M=8 gives 83.47107438. They verify
terminal equivalence, annual vectors, bounds, r<=g rejection, native comparison
and unchanged review opinions. No production function generates the expected
golden values.

```sh
NODE_AUTH_TOKEN="$(gh auth token)" npm run test:valuation
docker compose -p pfire-instruments-valuation-test -f compose.schema-test.yml -f compose.valuation-test.yml down
```

The isolated real-image smoke mounts original test goldens outside the production
image. It exercises pure calculations with a fixed clock and makes no provider,
review, ledger or production writes. No migration or fixture import is included.
