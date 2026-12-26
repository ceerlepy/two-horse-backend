/*
 * Owner decision 2026-12-26: stop fetching idman (training gallops)
 * from TJK for now. Since 17 Dec 2026 TJK answers most of these
 * requests with 429 and tjk.org/robots.txt disallows automated access.
 *
 * This switches off every TJK idman request: the race-screen training
 * job, its on-demand fetch, and the model's per-horse gallop refresh
 * and backfill. Stored rows and all code stay; set enabled to true to
 * resume. Without fresh rows the İdman tab hides itself (see
 * training/availability.ts) and the model uses whatever gallops are
 * stored (idman's measured model gain is small and not significant).
 */
export const TJK_IDMAN_FETCH = {
  enabled: false
} as const;
