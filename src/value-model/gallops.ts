import type { Env } from "../env";
import { acquireHttpHtml } from "../acquisition/http";
import { openTjkGate, runThroughGate, type TjkGate } from "../acquisition/tjk-pause";
import { TJK_IDMAN_FETCH } from "../acquisition/tjk-idman";
import { turkeyDate } from "../shared";
import { decodeEntities } from "./archive-parser";
import { addDays, tjkNumericId } from "./cities";
import type { Gallop } from "./features";

/*
 * A horse's latest training gallops (TJK keeps the newest 50 on
 * İdman İstatistikleri). The value model only looks back 30 days, so one
 * fetch per horse per race day is enough.
 *
 * The archive refit (training.ts) needs gallops before past races too, so
 * a one-off backfill walks every horse of the last backfillDays of the
 * result archive in horse-id order (a cursor, so a page that keeps
 * failing cannot stall it) with the tick capacity today's runners leave.
 * Rows are kept long enough to cover the refit window.
 */
export const GALLOP_CONFIG = {
  /* Small, spread batches: TJK rate-limits bursts (429 since 17 Dec
   * 2026). ~150 runners a day x 2 fetches still fit in 288 ticks. */
  horsesPerTick: 10,
  concurrency: 2,
  refetchAfterHours: 12,
  fetchTimeoutMs: 15_000,
  retentionDays: 430,
  backfillDays: 400
} as const;

const BACKFILL_KEY = "gallop-backfill";

export function gallopUrl(horseId: number): string {
  return `https://www.tjk.org/TR/YarisSever/Query/Data/IdmanIstatistikleri?QueryParameter_AtId=${horseId}`;
}

function cellText(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

/* "0.43.40" -> 43.4 seconds */
function splitSeconds(value: string): number | null {
  const m = /^(\d)\.(\d{2})\.(\d{2})$/.exec(value);
  return m ? Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) / 100 : null;
}

export function parseGallops(html: string): Gallop[] {
  const table = /<table[\s\S]*?<\/table>/.exec(html);
  if (!table) return [];
  const rows = [...table[0].matchAll(/<tr[\s\S]*?<\/tr>/g)].map(m => m[0]);
  if (!rows.length) return [];
  const headers = [...rows[0].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map(m => cellText(m[1]));
  const col = (name: string) => headers.indexOf(name);
  const iDate = col("İ. Tarihi"), iEffort = col("Durum"), iHip = col("İ. Hip."), iSurface = col("Pist");
  const iKind = col("İ. Türü");
  if (iDate < 0) return [];

  const out: Gallop[] = [];
  for (const row of rows.slice(1)) {
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(m => cellText(m[1]));
    if (cells.length !== headers.length) continue;
    const date = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(cells[iDate]);
    if (!date) continue;
    const splits: Record<string, number> = {};
    headers.forEach((h, i) => {
      const metres = /^(\d{3,4})m$/.exec(h);
      const seconds = metres ? splitSeconds(cells[i]) : null;
      if (metres && seconds != null) splits[metres[1]] = seconds;
    });
    out.push({
      date: `${date[3]}-${date[2]}-${date[1]}`,
      hippodrome: iHip >= 0 ? cells[iHip] : "",
      surface: iSurface >= 0 ? cells[iSurface] : "",
      effort: iEffort >= 0 ? cells[iEffort] : "",
      kind: iKind >= 0 ? cells[iKind] : "",
      splits
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

async function storeGallops(env: Env, horseId: number, gallops: Gallop[]): Promise<void> {
  const now = new Date().toISOString();
  const statements = gallops.map(g => env.DB.prepare(`
    INSERT OR REPLACE INTO horse_gallops(horse_id, gallop_date, hippodrome, surface, kind, effort, splits_json)
    VALUES(?,?,?,?,?,?,?)
  `).bind(horseId, g.date, g.hippodrome, g.surface, g.kind ?? "", g.effort, JSON.stringify(g.splits)));
  statements.push(env.DB.prepare(`
    INSERT INTO horse_gallop_state(horse_id, fetched_at, row_count) VALUES(?,?,?)
    ON CONFLICT(horse_id) DO UPDATE SET fetched_at=excluded.fetched_at, row_count=excluded.row_count
  `).bind(horseId, now, gallops.length));
  for (let i = 0; i < statements.length; i += 60) await env.DB.batch(statements.slice(i, i + 60));
}

async function fetchAndStore(env: Env, gate: TjkGate, ids: number[]): Promise<{ fetched: number; failed: number }> {
  let fetched = 0, failed = 0;
  await runThroughGate(gate, ids, GALLOP_CONFIG.concurrency, async id => {
    try {
      const page = await acquireHttpHtml(gallopUrl(id), { timeoutMs: GALLOP_CONFIG.fetchTimeoutMs, minimumBytes: 50 });
      await storeGallops(env, id, parseGallops(page.html));
      fetched++;
    } catch (error) {
      failed++;
      await gate.report(error);
    }
  });
  return { fetched, failed };
}

export interface GallopBackfill {
  cursor: number;
  done: boolean;
  fetched: number;
  failed: number;
}

export async function gallopBackfillState(env: Env): Promise<GallopBackfill> {
  const row = await env.DB.prepare(`SELECT value_json FROM value_model_cache WHERE cache_key = ?`)
    .bind(BACKFILL_KEY).first<any>();
  return row ? JSON.parse(row.value_json) : { cursor: 0, done: false, fetched: 0, failed: 0 };
}

/* Archive horses never fetched, next in horse-id order after the cursor. */
export async function backfillGallops(
  env: Env, limit: number, today = turkeyDate(), gate: TjkGate | null = null
): Promise<GallopBackfill> {
  const state = await gallopBackfillState(env);
  if (state.done || limit <= 0) return state;
  gate ??= await openTjkGate(env);
  if (!gate?.open) return state;
  const rows = await env.DB.prepare(`
    SELECT DISTINCT u.horse_id FROM result_archive_runners u
    LEFT JOIN horse_gallop_state s ON s.horse_id = u.horse_id
    WHERE u.race_date >= ? AND u.horse_id > ? AND s.horse_id IS NULL
    ORDER BY u.horse_id
    LIMIT ?
  `).bind(addDays(today, -GALLOP_CONFIG.backfillDays), state.cursor, limit).all<any>();
  const ids = (rows.results ?? []).map((r: any) => Number(r.horse_id));
  const result = await fetchAndStore(env, gate, ids);
  const next: GallopBackfill = {
    cursor: ids.length ? ids[ids.length - 1] : state.cursor,
    done: ids.length < limit,
    fetched: state.fetched + result.fetched,
    failed: state.failed + result.failed
  };
  await env.DB.prepare(`
    INSERT INTO value_model_cache(cache_key, value_json, updated_at) VALUES(?,?,?)
    ON CONFLICT(cache_key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
  `).bind(BACKFILL_KEY, JSON.stringify(next), new Date().toISOString()).run();
  return next;
}

/*
 * Today's runners whose gallops are missing or older than refetchAfterHours
 * first, then tomorrow's (laterIds, for the D+1 model); whatever capacity
 * is left goes to the archive backfill.
 */
export async function refreshGallops(
  env: Env, today = turkeyDate(), laterIds: number[] = []
): Promise<{ fetched: number; failed: number; paused?: boolean; disabled?: boolean }> {
  if (!TJK_IDMAN_FETCH.enabled) return { fetched: 0, failed: 0, disabled: true };
  const gate = await openTjkGate(env);
  if (!gate) return { fetched: 0, failed: 0, paused: true };
  const cutoff = new Date(Date.now() - GALLOP_CONFIG.refetchAfterHours * 3_600_000).toISOString();
  const rows = await env.DB.prepare(`
    SELECT DISTINCT u.horse_id AS identity
    FROM runners u
    JOIN races r USING (race_date, city, race_number)
    LEFT JOIN horse_gallop_state s
      ON s.horse_id = CAST(substr(u.horse_id, 11) AS INTEGER)
    WHERE u.race_date = ? AND u.horse_id LIKE 'tjk-horse:%'
      AND (r.starts_at IS NULL OR r.starts_at > ?)
      AND (s.fetched_at IS NULL OR s.fetched_at < ?)
    ORDER BY r.starts_at
    LIMIT ?
  `).bind(today, new Date().toISOString(), cutoff, GALLOP_CONFIG.horsesPerTick).all<any>();
  const ids = (rows.results ?? []).map((r: any) => tjkNumericId(r.identity)).filter((x): x is number => x != null);
  for (let i = 0; i < laterIds.length && ids.length < GALLOP_CONFIG.horsesPerTick; i += 90) {
    const chunk = laterIds.slice(i, i + 90).filter(id => !ids.includes(id));
    if (!chunk.length) continue;
    const fresh = await env.DB.prepare(`
      SELECT horse_id FROM horse_gallop_state WHERE horse_id IN (${chunk.map(() => "?").join(",")}) AND fetched_at >= ?
    `).bind(...chunk, cutoff).all<any>();
    const done = new Set((fresh.results ?? []).map((r: any) => Number(r.horse_id)));
    ids.push(...chunk.filter(id => !done.has(id)).slice(0, GALLOP_CONFIG.horsesPerTick - ids.length));
  }
  const result = await fetchAndStore(env, gate, ids);
  if (gate.open) await backfillGallops(env, GALLOP_CONFIG.horsesPerTick - ids.length, today, gate);
  return result;
}

export async function loadGallops(env: Env, horseIds: number[]): Promise<Map<number, Gallop[]>> {
  const out = new Map<number, Gallop[]>();
  if (!horseIds.length) return out;
  const marks = horseIds.map(() => "?").join(",");
  const fetched = await env.DB.prepare(`SELECT horse_id FROM horse_gallop_state WHERE horse_id IN (${marks})`)
    .bind(...horseIds).all<any>();
  for (const r of fetched.results ?? []) out.set(Number(r.horse_id), []);
  const rows = await env.DB.prepare(`
    SELECT horse_id, gallop_date, hippodrome, surface, effort, splits_json
    FROM horse_gallops WHERE horse_id IN (${marks}) ORDER BY gallop_date
  `).bind(...horseIds).all<any>();
  for (const r of rows.results ?? []) {
    const list = out.get(Number(r.horse_id)) ?? [];
    list.push({
      date: r.gallop_date, hippodrome: r.hippodrome, surface: r.surface, effort: r.effort,
      splits: JSON.parse(r.splits_json || "{}")
    });
    out.set(Number(r.horse_id), list);
  }
  return out;
}
