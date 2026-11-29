# Immutable dividend reviews and analysis archive

Schema step [instruments#62](https://github.com/marx-org/portfoliost-instruments/issues/62)
implements the storage boundary from accepted
[pfire-dividend-v1.0](https://github.com/marx-org/pfire-docs/blob/main/docs/proposals/dividend-research-methodology.md).
The explicit import/read service is implemented by #63; endpoints belong to #68.
Neither step adds provider calls, boot seeds, production content or an HTTP
authoring surface.

## Ownership and identity

- `instruments.dividend_research_reviews`: authored, immutable reviews keyed by
  `(listing_key, review_id)`, with a unique positive `(listing_key, version)`.
  `listing_key` references the existing `ticker_reference` row. Separate venues
  of the same ticker cannot share opinions by accident.
- `instruments.dividend_research_analysis_entries`: immutable EN/PL archive
  entries keyed by `(listing_key, entry_id)`. Kind is `update`, `deep-dive`,
  `mention` or `note`. Optional current/previous review references are composite
  FKs scoped to the same listing.
- Native fair-value currency/share basis, author safety opinion and frozen
  inputs are not algorithmic quality scores or mutable provider snapshots.
  Provider facts stay in the existing fundamentals/dividends/price/FX stores.
- Missing opinion values remain null; evidenced zero is a real numeric zero.
  Fair value requires currency and an explicit basis. Publication and insertion
  timestamps are distinct.

## Integrity

UPDATE, DELETE and TRUNCATE are refused for published review/archive rows.
An identical repeated import may use `ON CONFLICT DO NOTHING`; a changed
same-id publication cannot use an overwrite/upsert. Canonical SHA-256 hashes
support the #63 importer comparison but do not replace content validation.

A predecessor must already exist in the same listing with a strictly earlier
version and publication date. The importer additionally validates bundle
shape, EN/PL review sections, source rights/URLs, currency registry, timestamps
and native unit/share basis. Database checks enforce structure, attribution,
scores, version/id/hash constraints and nonempty bilingual archive prose.

## Migration and verification

`0012_dividend_research_reviews.sql` is one additive journal entry: Drizzle
generated the tables/keys/checks/indexes and snapshot; unsupported trigger and
COMMENT DDL is included from the custom scaffold in that same logical step.
Existing journal entries are unchanged. No DML or baseline reset is included.

`src/db/dividend-research-tables.test.ts` replays the actual `drizzle/` journal
via PGlite and checks FKs/identity/null/immutability and every table/column comment.

Fresh standalone smoke (requires the normal private-package build credential):

```sh
NODE_AUTH_TOKEN="$(gh auth token)" npm run test:schema
```

`compose.schema-test.yml` uses only an isolated project and tmpfs PostgreSQL,
with no host ports or shared stack services. The real image boot applies the
same journal before health becomes ready. The mounted read-only smoke verifies
journal count, empty publication tables, 32 column comments and guards. The
smoke script is not copied into the production image. Remove only this isolated
project when finished:

```sh
docker compose -p pfire-instruments-schema-test -f compose.schema-test.yml down
```

No production migration rollout or original review import is performed by this
test. Both remain owner-gated in the feature's final rollout.

## Operator import and reads (#63)

`src/services/dividend-research-reviews.ts` owns `validateBundle`,
`importReviewBundle`, `getLatestReview`, `getReview` and `listAnalysis`.
`src/scripts/dividend-research-import.ts` is the explicit operator CLI:

```sh
npm run build
npm run research:import -- --file /path/to/original-review.json --dry-run
```

Omitting `--dry-run` applies the validated bundle in one bounded transaction.
**Production apply requires owner-supplied original content and explicit
approval.** There is no automatic import, URL fetch, cron, editor or portfolio
write. The CLI accepts a regular UTF-8 JSON file of at most 1 MiB and fails
closed on malformed or conflicting input without printing DB credentials.

The version-1 CLI bundle has `schemaVersion`, `methodologyVersion`, exact
`listingKey`, optional synthetic marker, nullable `review` and bounded `analysis`
array. This is an operator format, not a duplicate HTTP response type. Review
fields include immutable id/version/prior id, UTC publication date/author,
dated permission-bearing citations, original EN/PL sections, frozen native
period/share/coverage inputs and optional authored safety/fair-value opinions.
Archive title/summary are always EN/PL; every linked source needs its citation.

Validation refuses unsupported versions, unknown listing/registry currency,
contradictory stored native listing currency, non-finite/out-of-bound opinions,
missing translations, executable markup/unsafe URL schemes/URL credentials,
future sources, incompatible basis and cross-listing/future review references.
The registry is shared with `/api/currencies`; imports do not walk providers.

Canonical semantic hashes sort object keys without changing text or array order.
Repeat identical content is a no-op; changed same-id/version content is refused.
Adding archive publications cannot alter an existing review hash. Every proposed
entry is validated before writes; transaction/statement/lock bounds and database
constraints preserve atomicity under conflicts.

Archive reads use date-descending/id-ascending order. Opaque cursors carry that
boundary and are validated against the exact listing/kind; pagination cannot
read another listing's publications by supplying its cursor.

Original **synthetic test fixtures** live under `test/fixtures/`, outside the
module image. They are rejected by normal imports. The test CLI additionally
requires both `--allow-test-fixture` and the explicit
`RESEARCH_IMPORT_ALLOW_TEST_FIXTURES=true` permission; never enable this for
production. PGlite tests and the isolated real-CLI smoke prove dry-run, apply,
repeat no-op, immutable refusal and Polish read-back:

```sh
NODE_AUTH_TOKEN="$(gh auth token)" npm run test:review-import
docker compose -p pfire-instruments-review-test -f compose.schema-test.yml -f compose.review-import-test.yml down
```

This smoke writes only test prerequisite facts and original test review content
to its own tmpfs database; it has no shared-stack ports or production credentials.
No fixture import runs in the production boot path.
