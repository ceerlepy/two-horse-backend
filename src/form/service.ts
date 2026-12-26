import type {
  Env
} from "../env";

import {
  acquireHttpHtml
} from "../acquisition/http";

import {
  openTjkGate,
  type TjkGate
} from "../acquisition/tjk-pause";

import {
  parseHorseHistoryPage
} from "./history-parser";

import {
  formCandidates,
  markFormFailure,
  persistHorseHistory,
  raceFormRuns
} from "./repository";

import type {
  HorseHistoryRun
} from "./types";

/*
 * TJK race history per horse (AtKosuBilgileri). Until Dec 2026 the cron
 * collected it for every horse on today's and tomorrow's cards; now it
 * only runs by hand (admin route) and "Son yarışlar" comes from our own
 * tables (local-history.ts), with these stored pages merged in first. Plain HTTP
 * only: with the browser user agent TJK answers in about a second,
 * so no Browser Rendering or Workers AI is ever spent here.
 */
export const HORSE_FORM_CONFIG = {
  /* History only changes after a horse runs, so once a day. */
  refreshAfterMinutes: 20 * 60,
  retryFailedAfterMinutes: 60,
  /* Small batches: TJK rate-limits bursts (429 since 17 Dec 2026). */
  batchSize: 6,
  concurrency: 2,
  fetchTimeoutMs: 20_000,
  /* Bounds the table: newest runs per horse kept, older deleted. */
  maxRunsPerHorse: 20,
  apiRunsPerHorse: 6
} as const;

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn:
    (item: T) =>
      Promise<R>,
  gate: TjkGate | null = null
): Promise<R[]> {
  const output:
    R[] = [];

  let cursor = 0;

  async function worker():
    Promise<void> {
    while (
      (gate?.open ?? true) &&
      cursor < items.length
    ) {
      const index =
        cursor++;

      output[index] =
        await fn(
          items[index]
        );
    }
  }

  await Promise.all(
    Array.from(
      {
        length:
          Math.min(
            limit,
            items.length
          )
      },
      () => worker()
    )
  );

  /* Items left unstarted after the gate closed leave holes. */
  return output.filter(
    item => item !== undefined
  );
}

/*
 * A first-time starter's page renders the results table with a
 * "no matching data" row. That is a real, empty history, not a
 * failure, so it must not be retried every hour.
 */
export function isEmptyHistoryPage(
  html: string
): boolean {
  return (
    html.includes("queryTable") &&
    /uygun veri bulunmamaktad/i.test(html)
  );
}

export async function fetchHorseHistory(
  url: string
): Promise<HorseHistoryRun[]> {
  const acquired =
    await acquireHttpHtml(
      url,
      {
        timeoutMs:
          HORSE_FORM_CONFIG.fetchTimeoutMs,
        minimumBytes:
          1_000
      }
    );

  const rows =
    parseHorseHistoryPage(
      acquired.html
    );

  if (
    !rows.length &&
    !isEmptyHistoryPage(
      acquired.html
    )
  ) {
    const html =
      acquired.html;

    const title =
      (html.match(/<title[^>]*>([^<]*)/i)?.[1] ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);

    const tableAt =
      html.indexOf("queryTable");

    const near =
      tableAt >= 0
        ? html
          .slice(tableAt, tableAt + 1500)
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .slice(0, 160)
        : "";

    throw new Error(
      `FORM_TABLE_NOT_FOUND:${JSON.stringify({
        bytes: html.length,
        title,
        hasTable: tableAt >= 0,
        near
      })}`
    );
  }

  return rows;
}

export async function refreshHorseForms(
  env: Env,
  force = false
): Promise<any> {
  const candidates =
    await formCandidates(
      env,
      {
        limit:
          HORSE_FORM_CONFIG.batchSize,
        refreshAfterMinutes:
          HORSE_FORM_CONFIG.refreshAfterMinutes,
        retryFailedAfterMinutes:
          HORSE_FORM_CONFIG.retryFailedAfterMinutes,
        force
      }
    );

  const gate =
    await openTjkGate(env);

  if (!gate) {
    return {
      processed: 0,
      updated: 0,
      paused: true,
      results: []
    };
  }

  const results =
    await mapLimit(
      candidates,
      HORSE_FORM_CONFIG.concurrency,

      async candidate => {
        try {
          const rows =
            await fetchHorseHistory(
              candidate.sourceUrl
            ).catch(error => {
              /*
               * For a horse that has never raced TJK answers the
               * worker with a short page without the results table
               * (seen live: 7.5 KB, no title). With no recent form
               * on today's card that is an empty history, not a
               * failure to retry every hour.
               */
              if (
                candidate.isDebut &&
                String(error?.message ?? "").startsWith(
                  "FORM_TABLE_NOT_FOUND"
                )
              ) {
                return [];
              }

              throw error;
            });

          await persistHorseHistory(
            env,
            candidate,
            rows,
            "http",
            HORSE_FORM_CONFIG.maxRunsPerHorse
          );

          return {
            horseKey:
              candidate.horseKey,
            status:
              "updated",
            rows:
              rows.length
          };
        } catch (error) {
          const message =
            error instanceof Error
              ? error.message
              : String(error);

          /*
           * Existing horse_form_history is intentionally
           * NOT deleted. That is our last-good cache.
           */
          await markFormFailure(
            env,
            candidate,
            message
          );

          await gate.report(error);

          return {
            horseKey:
              candidate.horseKey,
            status:
              "failed",
            error:
              message
          };
        }
      },
      gate
    );

  return {
    processed:
      results.length,

    updated:
      results.filter(
        result =>
          result.status === "updated"
      ).length,

    results
  };
}

export interface RaceFormResult {
  raceDate: string;
  city: string;
  raceNumber: number;
  horses: Array<{
    horseNumber: number;
    horseName: string;
    runs: HorseHistoryRun[];
  }>;
}

export async function getRaceForm(
  env: Env,
  raceDate: string,
  city: string,
  raceNumber: number
): Promise<RaceFormResult> {
  const { runners, runs } =
    await raceFormRuns(
      env,
      raceDate,
      city,
      raceNumber,
      HORSE_FORM_CONFIG.apiRunsPerHorse
    );

  return {
    raceDate,
    city,
    raceNumber,

    horses:
      runners.map(
        runner => ({
          horseNumber:
            runner.horseNumber,

          horseName:
            runner.horseName,

          runs:
            runner.horseKey
              ? runs.get(runner.horseKey) ?? []
              : []
        })
      )
  };
}
