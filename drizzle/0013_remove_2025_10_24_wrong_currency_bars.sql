-- #81 data repair: three overflow bars stored on 2025-10-24 in the wrong currency.
-- Each is guarded on its own bad close, so a bar that was already corrected is left alone.
--   ETFSP500.WA  60.3129  (252.6 before, 257.8 after: a EUR price on a PLN listing)
--   XMBR.DE      53.7774  (46.105 before, 46.69 after: a USD price on a EUR listing)
--   XDEW.MI      105.364  (90.2 before, 90.81 after: a USD price on a EUR listing)
-- The date becomes a gap, which the consumers carry forward from the previous close.
DELETE FROM "instruments"."price_bars" WHERE "symbol" = 'ETFSP500.WA' AND "date" = '2025-10-24' AND abs("close" - 60.3129) < 0.01;--> statement-breakpoint
DELETE FROM "instruments"."price_bars" WHERE "symbol" = 'XMBR.DE' AND "date" = '2025-10-24' AND abs("close" - 53.7774) < 0.01;--> statement-breakpoint
DELETE FROM "instruments"."price_bars" WHERE "symbol" = 'XDEW.MI' AND "date" = '2025-10-24' AND abs("close" - 105.364) < 0.01;
