-- 2026-12-19, owner's decision: stop reading expert sources we can no longer
-- read or do not count (verified on live traces):
--   afa              terminal shows a login form since 2026-12-10
--   banko_tahminler  Cloudflare bot challenge since 2026-11-30 (also its WP API)
--   yaris_dergisi    no picks since 2026-12-01
--   istinye_ganyan   publishes coupon legs only, which are never counted
-- Disabled sources are skipped by live and next-day refreshes alike.
-- Re-enable with enabled = 1 if one becomes readable with permission.
UPDATE source_registry
SET enabled = 0
WHERE source_key IN ('afa', 'banko_tahminler', 'yaris_dergisi', 'istinye_ganyan');
