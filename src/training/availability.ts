import type { Env } from "../env";

/*
 * The race screen's "İdman" tab is shown only for races whose stored
 * gallops are current. Since 17 Dec 2026 TJK answers most training
 * requests with 429, so most races have no rows or none at all; an
 * empty or stale tab reads as "this horse did not train". The decision
 * is made here, on stored rows only (no extra TJK request), so the tab
 * comes back by itself once the existing training job gets data again.
 */
export const TRAINING_AVAILABILITY = {
  /* At least one horse must have galloped this close to race day. */
  freshWithinDays: 7
} as const;


export function trainingRaceKey(
  city: string,
  raceNumber: number
): string {
  return `${city}|${raceNumber}`;
}


export async function loadFreshTrainingRaces(
  env: Env,
  raceDate: string
): Promise<Set<string>> {
  const rows = await env.DB.prepare(`
    SELECT city, race_number
    FROM race_training
    WHERE race_date = ?
      AND training_date IS NOT NULL
      AND training_date >= date(race_date, ?)
    GROUP BY city, race_number
  `)
    .bind(raceDate, `-${TRAINING_AVAILABILITY.freshWithinDays} days`)
    .all<{ city: string; race_number: number }>();

  return new Set(
    (rows.results ?? []).map(row => trainingRaceKey(row.city, Number(row.race_number)))
  );
}


export function markTrainingAvailable<T extends { races?: any[] }>(
  meetings: T[],
  freshRaces: ReadonlySet<string>
): T[] {
  return meetings.map(meeting => ({
    ...meeting,

    races: (meeting.races ?? []).map(race =>
      freshRaces.has(trainingRaceKey(race?.city, Number(race?.race_number)))
        ? { ...race, trainingAvailable: true }
        : race
    )
  }));
}
