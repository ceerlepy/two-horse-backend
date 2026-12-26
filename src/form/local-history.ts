import type {
  Env
} from "../env";

import {
  DOMESTIC_CITIES
} from "../value-model/cities";

import type {
  HorseHistoryRun
} from "./types";

/*
 * A horse's past runs rebuilt from data we already hold, so the
 * "Son yarışlar" screen no longer depends on fetching each horse's
 * page from TJK (blocked for us since 17 Dec 2026):
 *
 *  - result_archive_runners: every domestic result since Jul 2024
 *    with time, ganyan, gate, class and going (no jockey names);
 *  - learning_runner_features: every race we tracked since Aug 2026,
 *    labelled from the daily results, with jockey names. It keeps
 *    going on days the archive could not fetch.
 *
 * Runs stored from TJK horse pages (horse_form_history) stay first;
 * these sources only fill dates and fields that are missing there.
 */

/* One source of runs, keyed by our horse key ("tjk:<id>"). */
export type RunsByHorse =
  Map<string, HorseHistoryRun[]>;

const SURFACE_CODE: Record<string, string> = {
  Kum: "K",
  Çim: "Ç",
  Sentetik: "S"
};

const CITY_NAME =
  new Map(
    DOMESTIC_CITIES.map(city => [city.id, city.name])
  );

/* "Kum" + "Nemli" -> "K:Nemli", the same shape TJK horse pages use. */
export function trackLabel(
  surface: string | null | undefined,
  going: string | null | undefined
): string | null {
  const code =
    SURFACE_CODE[String(surface ?? "").trim()];

  return code
    ? `${code}:${String(going ?? "").trim()}`
    : null;
}

export function numericHorseId(
  horseKey: string
): number | null {
  const match =
    /^tjk:(\d+)$/.exec(horseKey);

  return match
    ? Number(match[1])
    : null;
}

/*
 * Merges runs per horse. Sources come in priority order; a horse runs
 * at most once a day, so runs are matched by date and each field takes
 * the first non-empty value. Newest `perHorse` runs are kept.
 */
export function mergeRuns(
  sources: RunsByHorse[],
  perHorse: number
): RunsByHorse {
  const byHorse =
    new Map<string, Map<string, HorseHistoryRun>>();

  for (const source of sources) {
    for (const [horseKey, runs] of source) {
      const byDate =
        byHorse.get(horseKey) ??
        new Map<string, HorseHistoryRun>();

      for (const run of runs) {
        const known =
          byDate.get(run.raceDate);

        byDate.set(
          run.raceDate,
          known
            ? fillMissing(known, run)
            : { ...run }
        );
      }

      byHorse.set(horseKey, byDate);
    }
  }

  return new Map(
    [...byHorse].map(([horseKey, byDate]) => [
      horseKey,
      [...byDate.values()]
        .sort((a, b) => b.raceDate.localeCompare(a.raceDate))
        .slice(0, perHorse)
    ])
  );
}

function fillMissing(
  primary: HorseHistoryRun,
  extra: HorseHistoryRun
): HorseHistoryRun {
  const merged: Record<string, unknown> =
    { ...primary };

  for (const [field, value] of Object.entries(extra)) {
    const current =
      merged[field];

    if (
      (current === null || current === undefined || current === "") &&
      value !== null &&
      value !== undefined
    ) {
      merged[field] = value;
    }
  }

  return merged as unknown as HorseHistoryRun;
}

function placeholders(
  count: number
): string {
  return Array.from({ length: count }, () => "?").join(",");
}

function group(
  rows: Array<{ horseKey: string; run: HorseHistoryRun }>
): RunsByHorse {
  const output: RunsByHorse =
    new Map();

  for (const { horseKey, run } of rows) {
    const list =
      output.get(horseKey) ?? [];

    list.push(run);
    output.set(horseKey, list);
  }

  return output;
}

const nullableNumber = (
  value: unknown
): number | null =>
  value === null || value === undefined
    ? null
    : Number(value);

/* Runs from the TJK results archive (Jul 2024 to the last archived day). */
export async function archiveRuns(
  env: Env,
  horseKeys: string[],
  perHorse: number
): Promise<RunsByHorse> {
  const ids =
    horseKeys
      .map(numericHorseId)
      .filter((id): id is number => id !== null);

  if (!ids.length) {
    return new Map();
  }

  const rows =
    (
      await env.DB.prepare(`
        SELECT *
        FROM (
          SELECT
            a.horse_id,
            a.race_date,
            a.finish_position,
            a.time_sec,
            a.ganyan,
            a.weight,
            a.hp,
            a.start_position,
            a.jockey_id,
            r.city_id,
            r.race_number,
            r.distance_meters,
            r.surface,
            r.going,
            r.class_text,
            ROW_NUMBER() OVER (
              PARTITION BY a.horse_id
              ORDER BY a.race_date DESC
            ) AS rn
          FROM result_archive_runners a
          JOIN result_archive_races r
            ON r.race_code = a.race_code
          WHERE a.horse_id IN (${placeholders(ids.length)})
        )
        WHERE rn <= ?
      `)
        .bind(...ids, perHorse)
        .all<any>()
    ).results ?? [];

  const jockeys =
    await jockeyNames(
      env,
      [...new Set(rows.map(row => row.jockey_id).filter(id => id !== null))]
    );

  return group(
    rows.map(row => ({
      horseKey: `tjk:${row.horse_id}`,
      run: {
        raceDate: String(row.race_date),
        city: CITY_NAME.get(Number(row.city_id)) ?? null,
        distanceMeters: nullableNumber(row.distance_meters),
        track: trackLabel(row.surface, row.going),
        finishPosition: nullableNumber(row.finish_position),
        weight: nullableNumber(row.weight),
        jockey: jockeys.get(Number(row.jockey_id)) ?? null,
        odds: nullableNumber(row.ganyan),
        hp: nullableNumber(row.hp),
        finishTime: formatFinishTime(nullableNumber(row.time_sec)),
        finishTimeSeconds: nullableNumber(row.time_sec),
        startPosition: nullableNumber(row.start_position),
        raceNumber: nullableNumber(row.race_number),
        raceClass: row.class_text ?? null
      }
    }))
  );
}

/* Runs from the races we tracked ourselves, labelled by daily results. */
export async function trackedRuns(
  env: Env,
  horseKeys: string[],
  perHorse: number
): Promise<RunsByHorse> {
  const ids =
    horseKeys
      .map(numericHorseId)
      .filter((id): id is number => id !== null)
      .map(id => `tjk-horse:${id}`);

  if (!ids.length) {
    return new Map();
  }

  const rows =
    (
      await env.DB.prepare(`
        SELECT *
        FROM (
          SELECT
            f.horse_id,
            f.race_date,
            f.city,
            f.race_number,
            f.finish_position,
            f.weight,
            f.hp,
            f.jockey,
            l.distance_meters,
            l.track,
            ROW_NUMBER() OVER (
              PARTITION BY f.horse_id
              ORDER BY f.race_date DESC
            ) AS rn
          FROM learning_runner_features f
          LEFT JOIN learning_races l
            ON l.race_date = f.race_date
            AND l.city = f.city
            AND l.race_number = f.race_number
          WHERE f.horse_id IN (${placeholders(ids.length)})
            AND f.finish_position IS NOT NULL
        )
        WHERE rn <= ?
      `)
        .bind(...ids, perHorse)
        .all<any>()
    ).results ?? [];

  return group(
    rows.map(row => ({
      horseKey: `tjk:${String(row.horse_id).slice("tjk-horse:".length)}`,
      run: {
        raceDate: String(row.race_date),
        city: row.city ?? null,
        distanceMeters: nullableNumber(row.distance_meters),
        /* Going is not stored for tracked races: surface only. */
        track: trackLabel(row.track, null),
        finishPosition: nullableNumber(row.finish_position),
        weight: nullableNumber(row.weight),
        jockey: row.jockey ?? null,
        odds: null,
        hp: nullableNumber(row.hp),
        raceNumber: nullableNumber(row.race_number)
      }
    }))
  );
}

/* Archive rows carry TJK jockey ids; names come from tracked races. */
async function jockeyNames(
  env: Env,
  ids: number[]
): Promise<Map<number, string>> {
  if (!ids.length) {
    return new Map();
  }

  const rows =
    (
      await env.DB.prepare(`
        SELECT jockey_id, MAX(jockey) AS jockey
        FROM learning_runner_features
        WHERE jockey_id IN (${placeholders(ids.length)})
          AND jockey IS NOT NULL
        GROUP BY jockey_id
      `)
        .bind(...ids.map(id => `tjk-jockey:${id}`))
        .all<any>()
    ).results ?? [];

  return new Map(
    rows.map(row => [
      Number(String(row.jockey_id).slice("tjk-jockey:".length)),
      String(row.jockey)
    ])
  );
}

/* 84.54 -> "1.24.54", TJK's "Derece" format. */
export function formatFinishTime(
  seconds: number | null
): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }

  const hundredths =
    Math.round(seconds * 100);

  const minutes =
    Math.floor(hundredths / 6000);

  const rest =
    ((hundredths % 6000) / 100).toFixed(2).padStart(5, "0");

  return `${minutes}.${rest}`;
}
