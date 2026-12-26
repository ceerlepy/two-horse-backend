import type { Env } from "../env";
import { acquireHttpHtml } from "../acquisition/http";
import { errorMessage, turkeyDate } from "../shared";
import { parseArchiveIndex, parseArchiveMeeting } from "./archive-parser";
import { deriveMeeting, type DerivedMeeting } from "./derive";
import { addDays, tjkQueryDate } from "./cities";

/*
 * Archives TJK's daily result pages for domestic meetings. Today's value
 * model only needs history up to yesterday, so each tick first makes sure
 * the most recent dates are in, then walks backwards to backfillStart a
 * few dates at a time. The full backfill (~825 dates) takes about a day of
 * ticks and is then idle apart from one new date per day.
 *
 * `revision` bumps when the parser starts storing a new field (2: start
 * position). Dates archived by an older revision stay "done" (coverage is
 * unaffected) and are re-fetched, newest first, with whatever tick
 * capacity is left after new dates.
 */
export const ARCHIVE_CONFIG = {
  backfillStart: "2024-07-01",
  datesPerTick: 4,
  maxAttempts: 6,
  retryAfterMinutes: 60,
  /*
   * A date that used up maxAttempts is still tried again this often. It
   * used to be skipped for good, and one skipped date leaves the archive
   * incomplete, which pauses the value model's daily predictions (and the
   * features the single model reads). TJK 429s on 17-18 Dec 2026 did that.
   * TJK's 429 asks for a 30-minute wait. Since 17 Dec 2026 TJK refuses
   * dated pages to us outright, so retrying every 6 hours only repeated
   * the same refused request four times a day; once a day is enough to
   * notice when access returns.
   */
  exhaustedRetryHours: 24,
  /*
   * Archive dates that may be missing while the value model still
   * predicts. Measured on 815 live races (5 Oct-16 Dec 2026): the single
   * model without any archive feature lost 0.0156 log-loss against full
   * features, most of its edge over AGF (0.0209).
   */
  maxMissingDates: 14,
  fetchTimeoutMs: 30_000,
  retentionDays: 800,
  revision: 2
} as const;

const INDEX_URL = "https://www.tjk.org/TR/YarisSever/Info/Page/GunlukYarisSonuclari?QueryParameter_Tarih=";

function archivePage(url: string) {
  return acquireHttpHtml(url, { timeoutMs: ARCHIVE_CONFIG.fetchTimeoutMs, minimumBytes: 1000 });
}
export async function archiveDate(env: Env, raceDate: string): Promise<number> {
  const index = await archivePage(INDEX_URL + tjkQueryDate(raceDate));
  const links = parseArchiveIndex(index.html);

  for (const link of links) {
    const page = await archivePage(link.url);
    await storeArchiveMeeting(env, raceDate, link.cityId, deriveMeeting(link.cityId, parseArchiveMeeting(page.html)));
  }
  return links.length;
}

/* Writes one meeting's races and starters (idempotent: same race code, same row). */
export async function storeArchiveMeeting(
  env: Env, raceDate: string, cityId: number, meeting: DerivedMeeting
): Promise<void> {
  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [];

  for (const r of meeting.races) {
    statements.push(env.DB.prepare(`
      INSERT OR REPLACE INTO result_archive_races(
        race_code, race_date, city_id, race_number, distance_meters, surface,
        breed, going, class_text, prize1, market_ok, fetched_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    `).bind(r.raceCode, raceDate, cityId, r.raceNumber, r.distanceMeters, r.surface,
      r.breed, r.going, r.classText, r.prize1, r.marketOk ? 1 : 0, now));
  }
  for (const u of meeting.runners) {
    statements.push(env.DB.prepare(`
      INSERT OR REPLACE INTO result_archive_runners(
        race_code, race_date, horse_id, horse_number, finish_position, time_sec, ganyan,
        agf_percent, p_win, jockey_id, trainer_id, weight, hp, fig, start_position
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).bind(u.raceCode, raceDate, u.horseId, u.horseNumber,
      u.finishPosition, u.timeSec, u.ganyan, u.agfPercent, u.pWin, u.jockeyId, u.trainerId,
      u.weight, u.hp, u.fig, u.startPosition));
  }
  for (let i = 0; i < statements.length; i += 80) {
    await env.DB.batch(statements.slice(i, i + 80));
  }
}

/*
 * The evening results page we already fetch for labels
 * (Sehir/GunlukYarisSonuclari?SehirId=..) is the same page the archive
 * reads, with time, ganyan, gate, jockey and horse ids. Archiving it there
 * keeps the archive growing without the dated index page TJK refuses us
 * since 17 Dec 2026, and without any extra request.
 */
export async function archiveFromResultsPage(
  env: Env, raceDate: string, cityId: number, html: string
): Promise<{ races: number; runners: number; dateComplete: boolean }> {
  const meeting = deriveMeeting(cityId, parseArchiveMeeting(html));
  if (!meeting.runners.length) throw new Error("ARCHIVE_FROM_RESULTS_EMPTY");
  await storeArchiveMeeting(env, raceDate, cityId, meeting);
  return {
    races: meeting.races.length,
    runners: meeting.runners.length,
    dateComplete: await markArchiveDateIfComplete(env, raceDate)
  };
}

/*
 * A date is archived once every race on that day's domestic card has its
 * winner in the archive. Until then it stays pending for the regular
 * archive step.
 */
export async function markArchiveDateIfComplete(env: Env, raceDate: string): Promise<boolean> {
  const row = await env.DB.prepare(`
    SELECT
      (SELECT COUNT(*) FROM races WHERE race_date = ?) AS card,
      (SELECT COUNT(DISTINCT city) FROM races WHERE race_date = ?) AS meetings,
      (SELECT COUNT(*) FROM result_archive_races r WHERE r.race_date = ? AND EXISTS (
        SELECT 1 FROM result_archive_runners u WHERE u.race_code = r.race_code AND u.finish_position = 1
      )) AS archived
  `).bind(raceDate, raceDate, raceDate).first<{ card: number; meetings: number; archived: number }>();
  const card = Number(row?.card ?? 0);
  if (!card || Number(row?.archived ?? 0) < card) return false;
  await env.DB.prepare(`
    INSERT INTO result_archive_dates(race_date, status, meetings, attempts, last_error, updated_at, revision)
    VALUES(?, 'done', ?, 0, NULL, ?, ?)
    ON CONFLICT(race_date) DO UPDATE SET status='done', meetings=excluded.meetings,
      last_error=NULL, updated_at=excluded.updated_at, revision=excluded.revision
  `).bind(raceDate, Number(row?.meetings ?? 0), new Date().toISOString(), ARCHIVE_CONFIG.revision).run();
  return true;
}

/* Dates still to archive, newest first: yesterday back to backfillStart. */
function turkeyHour(now = new Date()): number {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Istanbul", hour: "2-digit", hour12: false }).format(now));
}

export async function pendingArchiveDates(
  env: Env, limit: number, today = turkeyDate(), hour = turkeyHour()
): Promise<string[]> {
  const rows = await env.DB.prepare(`
    SELECT race_date, status, attempts, updated_at, revision FROM result_archive_dates
  `).all<any>();
  const known = new Map((rows.results ?? []).map((r: any) => [String(r.race_date), r]));
  const retryBefore = Date.now() - ARCHIVE_CONFIG.retryAfterMinutes * 60_000;
  const exhaustedRetryBefore = Date.now() - ARCHIVE_CONFIG.exhaustedRetryHours * 3_600_000;

  const out: string[] = [];
  /* Yesterday's late meetings are only certainly final by the morning. */
  const newest = addDays(today, hour >= 6 ? -1 : -2);
  for (let d = newest; d >= ARCHIVE_CONFIG.backfillStart && out.length < limit; d = addDays(d, -1)) {
    const row: any = known.get(d);
    if (!row) { out.push(d); continue; }
    if (row.status === "done") continue;
    const exhausted = Number(row.attempts) >= ARCHIVE_CONFIG.maxAttempts;
    if (Date.parse(row.updated_at) <= (exhausted ? exhaustedRetryBefore : retryBefore)) out.push(d);
  }
  const stale = [...known.values()]
    .filter((r: any) => r.status === "done" && Number(r.revision ?? 1) < ARCHIVE_CONFIG.revision &&
      Date.parse(r.updated_at) <= retryBefore)
    .map((r: any) => String(r.race_date))
    .sort((a, b) => b.localeCompare(a));
  for (const d of stale) {
    if (out.length >= limit) break;
    out.push(d);
  }
  return out;
}

export async function refreshResultArchive(env: Env): Promise<{ archived: string[]; failed: string[] }> {
  const archived: string[] = [];
  const failed: string[] = [];
  for (const raceDate of await pendingArchiveDates(env, ARCHIVE_CONFIG.datesPerTick)) {
    const now = new Date().toISOString();
    try {
      const meetings = await archiveDate(env, raceDate);
      await env.DB.prepare(`
        INSERT INTO result_archive_dates(race_date, status, meetings, attempts, last_error, updated_at, revision)
        VALUES(?, 'done', ?, 1, NULL, ?, ?)
        ON CONFLICT(race_date) DO UPDATE SET status='done', meetings=excluded.meetings,
          attempts=result_archive_dates.attempts+1, last_error=NULL, updated_at=excluded.updated_at,
          revision=excluded.revision
      `).bind(raceDate, meetings, now, ARCHIVE_CONFIG.revision).run();
      archived.push(raceDate);
    } catch (error) {
      await env.DB.prepare(`
        INSERT INTO result_archive_dates(race_date, status, meetings, attempts, last_error, updated_at)
        VALUES(?, 'failed', 0, 1, ?, ?)
        ON CONFLICT(race_date) DO UPDATE SET
          -- a failed re-fetch keeps an already archived date usable
          status=CASE WHEN result_archive_dates.status='done' THEN 'done' ELSE 'failed' END,
          attempts=CASE WHEN result_archive_dates.status='done' THEN result_archive_dates.attempts
            ELSE result_archive_dates.attempts+1 END,
          last_error=excluded.last_error, updated_at=excluded.updated_at
      `).bind(raceDate, errorMessage(error).slice(0, 300), now).run();
      failed.push(raceDate);
    }
  }
  return { archived, failed };
}

/*
 * Oldest date from which the archive covers every day up to yesterday,
 * allowing at most `maxMissingDates` missing days. A missing day only
 * leaves the runs of that day out of later features; refusing to predict
 * at all left the single model without any archive feature (TJK refused
 * dated pages from 17 Dec 2026, no predictions from 19 Dec). The missing
 * days are reported, so the gap stays visible in diagnostics.
 */
export async function archiveCoverage(
  env: Env, today = turkeyDate()
): Promise<{ completeFrom: string | null; doneDates: number; missingDates: string[] }> {
  const rows = await env.DB.prepare(`
    SELECT race_date FROM result_archive_dates WHERE status='done' ORDER BY race_date DESC
  `).all<any>();
  const done = new Set((rows.results ?? []).map((r: any) => String(r.race_date)));
  return coverageFrom(done, today);
}

export function coverageFrom(
  done: Set<string>, today: string
): { completeFrom: string | null; doneDates: number; missingDates: string[] } {
  const missingDates: string[] = [];
  let completeFrom: string | null = null;
  /* Days older than the oldest archived one are not gaps: history simply starts there. */
  const oldest = [...done].reduce((min, d) => (d < min ? d : min), today);
  const floor = oldest > ARCHIVE_CONFIG.backfillStart ? oldest : ARCHIVE_CONFIG.backfillStart;
  for (let d = addDays(today, -1); d >= floor; d = addDays(d, -1)) {
    if (done.has(d)) completeFrom = d;
    else if (missingDates.length < ARCHIVE_CONFIG.maxMissingDates) missingDates.push(d);
    else break;
  }
  return { completeFrom, doneDates: done.size, missingDates };
}
