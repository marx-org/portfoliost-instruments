CREATE TABLE "instruments"."dividend_research_analysis_entries" (
	"listing_key" text NOT NULL,
	"entry_id" text NOT NULL,
	"kind" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"review_id" text,
	"previous_review_id" text,
	"title_en" text NOT NULL,
	"title_pl" text NOT NULL,
	"summary_en" text NOT NULL,
	"summary_pl" text NOT NULL,
	"source_url" text,
	"provenance" jsonb NOT NULL,
	"content_hash" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dividend_research_analysis_entries_listing_key_entry_id_pk" PRIMARY KEY("listing_key","entry_id"),
	CONSTRAINT "dividend_analysis_id_nonempty" CHECK (length(btrim("instruments"."dividend_research_analysis_entries"."entry_id")) > 0),
	CONSTRAINT "dividend_analysis_kind" CHECK ("instruments"."dividend_research_analysis_entries"."kind" in ('update', 'deep-dive', 'mention', 'note')),
	CONSTRAINT "dividend_analysis_bilingual" CHECK (length(btrim("instruments"."dividend_research_analysis_entries"."title_en")) > 0 and length(btrim("instruments"."dividend_research_analysis_entries"."title_pl")) > 0 and length(btrim("instruments"."dividend_research_analysis_entries"."summary_en")) > 0 and length(btrim("instruments"."dividend_research_analysis_entries"."summary_pl")) > 0),
	CONSTRAINT "dividend_analysis_previous_requires_review" CHECK ("instruments"."dividend_research_analysis_entries"."previous_review_id" is null or ("instruments"."dividend_research_analysis_entries"."review_id" is not null and "instruments"."dividend_research_analysis_entries"."previous_review_id" <> "instruments"."dividend_research_analysis_entries"."review_id")),
	CONSTRAINT "dividend_analysis_provenance_object" CHECK (jsonb_typeof("instruments"."dividend_research_analysis_entries"."provenance") = 'object'),
	CONSTRAINT "dividend_analysis_hash" CHECK ("instruments"."dividend_research_analysis_entries"."content_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "instruments"."dividend_research_reviews" (
	"listing_key" text NOT NULL,
	"review_id" text NOT NULL,
	"version" integer NOT NULL,
	"previous_review_id" text,
	"schema_version" integer NOT NULL,
	"methodology_version" text NOT NULL,
	"reviewed_at" timestamp with time zone NOT NULL,
	"author" text NOT NULL,
	"sources" jsonb NOT NULL,
	"sections" jsonb NOT NULL,
	"frozen_inputs" jsonb NOT NULL,
	"safety_score" numeric(5, 2),
	"safety_rating" text,
	"fair_value" numeric(28, 8),
	"currency" char(3),
	"basis" text,
	"content_hash" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dividend_research_reviews_listing_key_review_id_pk" PRIMARY KEY("listing_key","review_id"),
	CONSTRAINT "dividend_reviews_id_nonempty" CHECK (length(btrim("instruments"."dividend_research_reviews"."review_id")) > 0),
	CONSTRAINT "dividend_reviews_positive_versions" CHECK ("instruments"."dividend_research_reviews"."version" > 0 and "instruments"."dividend_research_reviews"."schema_version" > 0),
	CONSTRAINT "dividend_reviews_author_nonempty" CHECK (length(btrim("instruments"."dividend_research_reviews"."author")) > 0),
	CONSTRAINT "dividend_reviews_methodology_nonempty" CHECK (length(btrim("instruments"."dividend_research_reviews"."methodology_version")) > 0),
	CONSTRAINT "dividend_reviews_not_self_previous" CHECK ("instruments"."dividend_research_reviews"."previous_review_id" is null or "instruments"."dividend_research_reviews"."previous_review_id" <> "instruments"."dividend_research_reviews"."review_id"),
	CONSTRAINT "dividend_reviews_sources_array" CHECK (jsonb_typeof("instruments"."dividend_research_reviews"."sources") = 'array' and jsonb_array_length("instruments"."dividend_research_reviews"."sources") > 0),
	CONSTRAINT "dividend_reviews_sections_object" CHECK (jsonb_typeof("instruments"."dividend_research_reviews"."sections") = 'object'),
	CONSTRAINT "dividend_reviews_inputs_object" CHECK (jsonb_typeof("instruments"."dividend_research_reviews"."frozen_inputs") = 'object'),
	CONSTRAINT "dividend_reviews_safety_bounds" CHECK ("instruments"."dividend_research_reviews"."safety_score" is null or "instruments"."dividend_research_reviews"."safety_score" between 0 and 100),
	CONSTRAINT "dividend_reviews_currency_code" CHECK ("instruments"."dividend_research_reviews"."currency" is null or "instruments"."dividend_research_reviews"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "dividend_reviews_fair_value_basis" CHECK ("instruments"."dividend_research_reviews"."fair_value" is null or ("instruments"."dividend_research_reviews"."currency" is not null and "instruments"."dividend_research_reviews"."basis" is not null and length(btrim("instruments"."dividend_research_reviews"."basis")) > 0 and "instruments"."dividend_research_reviews"."fair_value" <> 'NaN'::numeric)),
	CONSTRAINT "dividend_reviews_hash" CHECK ("instruments"."dividend_research_reviews"."content_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "instruments"."dividend_research_analysis_entries" ADD CONSTRAINT "dividend_research_analysis_entries_listing_key_ticker_reference_listing_key_fk" FOREIGN KEY ("listing_key") REFERENCES "instruments"."ticker_reference"("listing_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instruments"."dividend_research_analysis_entries" ADD CONSTRAINT "dividend_analysis_review_fk" FOREIGN KEY ("listing_key","review_id") REFERENCES "instruments"."dividend_research_reviews"("listing_key","review_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instruments"."dividend_research_analysis_entries" ADD CONSTRAINT "dividend_analysis_previous_fk" FOREIGN KEY ("listing_key","previous_review_id") REFERENCES "instruments"."dividend_research_reviews"("listing_key","review_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instruments"."dividend_research_reviews" ADD CONSTRAINT "dividend_research_reviews_listing_key_ticker_reference_listing_key_fk" FOREIGN KEY ("listing_key") REFERENCES "instruments"."ticker_reference"("listing_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instruments"."dividend_research_reviews" ADD CONSTRAINT "dividend_reviews_previous_fk" FOREIGN KEY ("listing_key","previous_review_id") REFERENCES "instruments"."dividend_research_reviews"("listing_key","review_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dividend_analysis_listing_date_idx" ON "instruments"."dividend_research_analysis_entries" USING btree ("listing_key","published_at" DESC NULLS LAST,"entry_id");--> statement-breakpoint
CREATE INDEX "dividend_analysis_listing_kind_date_idx" ON "instruments"."dividend_research_analysis_entries" USING btree ("listing_key","kind","published_at" DESC NULLS LAST,"entry_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dividend_reviews_listing_version_uidx" ON "instruments"."dividend_research_reviews" USING btree ("listing_key","version");--> statement-breakpoint
CREATE INDEX "dividend_reviews_listing_date_idx" ON "instruments"."dividend_research_reviews" USING btree ("listing_key","reviewed_at" DESC NULLS LAST,"review_id");
--> statement-breakpoint
-- #62: keep this logical step in one journal entry. Table/constraint/index DDL
-- above is Drizzle-generated; unsupported trigger/comment DDL below came from
-- the --custom scaffold. No existing migration or provider store is changed.
CREATE FUNCTION instruments.reject_dividend_publication_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; publish a new immutable version', TG_TABLE_NAME
    USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER dividend_reviews_immutable
BEFORE UPDATE OR DELETE ON instruments.dividend_research_reviews
FOR EACH ROW EXECUTE FUNCTION instruments.reject_dividend_publication_mutation();
--> statement-breakpoint
CREATE TRIGGER dividend_reviews_no_truncate
BEFORE TRUNCATE ON instruments.dividend_research_reviews
FOR EACH STATEMENT EXECUTE FUNCTION instruments.reject_dividend_publication_mutation();
--> statement-breakpoint
CREATE TRIGGER dividend_analysis_immutable
BEFORE UPDATE OR DELETE ON instruments.dividend_research_analysis_entries
FOR EACH ROW EXECUTE FUNCTION instruments.reject_dividend_publication_mutation();
--> statement-breakpoint
CREATE TRIGGER dividend_analysis_no_truncate
BEFORE TRUNCATE ON instruments.dividend_research_analysis_entries
FOR EACH STATEMENT EXECUTE FUNCTION instruments.reject_dividend_publication_mutation();
--> statement-breakpoint
CREATE FUNCTION instruments.check_dividend_review_predecessor()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous_version integer;
  previous_date timestamptz;
BEGIN
  IF NEW.previous_review_id IS NOT NULL THEN
    SELECT version, reviewed_at INTO previous_version, previous_date
      FROM instruments.dividend_research_reviews
      WHERE listing_key = NEW.listing_key AND review_id = NEW.previous_review_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Previous review must exist in the same listing'
        USING ERRCODE = '23503';
    END IF;
    IF NEW.version <= previous_version OR NEW.reviewed_at <= previous_date THEN
      RAISE EXCEPTION 'Previous review must have an earlier version and publication date'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER dividend_reviews_predecessor
BEFORE INSERT ON instruments.dividend_research_reviews
FOR EACH ROW EXECUTE FUNCTION instruments.check_dividend_review_predecessor();
--> statement-breakpoint
COMMENT ON TABLE instruments.dividend_research_reviews IS
  'Instruments-owned immutable authored dividend reviews, scoped to listing/version. Live provider facts remain in existing stores; no production fixtures.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.listing_key IS
  'Existing ticker_reference exchange::ticker identity; prevents mixing venues or ADRs of the same issuer.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.review_id IS
  'Immutable author-supplied review id, unique within the listing.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.version IS
  'Positive publication version, unique per listing; predecessor versions are strictly earlier.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.previous_review_id IS
  'Optional earlier immutable review id in the same listing; null means no prior review, not unchanged.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.schema_version IS
  'Positive validated bundle format version, separate from the financial methodology version.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.methodology_version IS
  'Frozen original formula/coverage/scoring version; new rules cannot rewrite an old review.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.reviewed_at IS
  'Author publication instant (timestamptz); distinct from provider as-of/fetched-at and database insertion time.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.author IS
  'Nonempty original author attribution; never a fabricated analyst or LLM recommendation.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.sources IS
  'Nonempty JSON array of original citations with URLs, source/publication dates and permission attribution, validated by the operator importer.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.sections IS
  'Plain original section prose JSON object; published sections contain EN and PL together, never an English fallback.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.frozen_inputs IS
  'Review evidence JSON object retaining native money/per-share units, currency, period, share/split basis, source/as-of and missing-coverage metadata; not a live provider mirror.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.safety_score IS
  'Optional authored safety opinion on 0..100; null means unreviewed, not zero. Separate from algorithmic quality evidence.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.safety_rating IS
  'Optional authored safety classification; immutable opinion, not an automatically refreshed quality label.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.fair_value IS
  'Optional authored native currency/share fair value on the recorded basis; null means no opinion, not worthless.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.currency IS
  'ISO-4217 native fair-value currency; registry validated on import, required for non-null fair value.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.basis IS
  'Explicit authored valuation/period/share basis, required with fair value; unknown inputs cannot be relabelled FCFE.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.content_hash IS
  'Lowercase SHA-256 of canonical semantic bundle content; identical imports may no-op, changed same-id content is rejected.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_reviews.created_at IS
  'Database insertion timestamp, never used as provider freshness or authored review date.';
--> statement-breakpoint
COMMENT ON TABLE instruments.dividend_research_analysis_entries IS
  'Instruments-owned immutable bilingual issuer analysis archive; not a newsletter, News dashboard, ledger or scenario store.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.listing_key IS
  'Existing ticker_reference exchange::ticker identity; all optional review references are scoped to this exact listing.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.entry_id IS
  'Immutable archive publication id, unique within the listing and the pagination tie-breaker.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.kind IS
  'Archive filter kind: update, deep-dive, mention or note; not a provider event status.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.published_at IS
  'Author publication instant; ordered descending with entry_id for deterministic cursor pages.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.review_id IS
  'Optional immutable review id in this listing; null for an independent mention/note without a review.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.previous_review_id IS
  'Optional prior same-listing review for an update; requires a distinct current review reference.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.title_en IS
  'Nonempty original English publication title, plain text.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.title_pl IS
  'Nonempty original Polish publication title; no silent English substitution.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.summary_en IS
  'Nonempty attributed English summary, plain text rather than executable HTML.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.summary_pl IS
  'Nonempty attributed Polish summary published in the same immutable entry.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.source_url IS
  'Optional cited source URL, scheme/credentials validated by the importer; null for original text without an external link.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.provenance IS
  'Frozen JSON object of attribution, source/permission and publication metadata, independent from live provider freshness.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.content_hash IS
  'Lowercase canonical content SHA-256; identical repeat import no-ops, changed same-id publication is refused.';
--> statement-breakpoint
COMMENT ON COLUMN instruments.dividend_research_analysis_entries.created_at IS
  'Database insertion timestamp, not the authored publication or source date.';
