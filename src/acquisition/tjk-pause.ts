import type { Env } from "../env";

/*
 * Since 17 Dec 2026 TJK answers dated pages with 429 and
 * `retry-after: 1800`. The bulk jobs (gallops, horse history,
 * training comparison) used to keep asking every 5-minute tick
 * anyway: gallops kept no failure record, so the same 30 horses
 * were retried 12 times an hour, all into the 429.
 *
 * One 429 on a bulk page now pauses every bulk TJK job for the
 * wait TJK asks for. Program, AGF and results are not bulk jobs
 * and keep their own cadence.
 */
export const TJK_PAUSE = {
  stateKey: "tjk:bulk-pause",
  minutes: 30
} as const;

export function isTjkRateLimit(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : String(error ?? "");
  return message.startsWith("HTTP_429");
}

export async function tjkPausedUntil(
  env: Env,
  now: number = Date.now()
): Promise<string | null> {
  const row = await env.DB.prepare(`
    SELECT next_allowed_at FROM refresh_state WHERE pipeline_key = ?
  `)
    .bind(TJK_PAUSE.stateKey)
    .first<{ next_allowed_at: string | null }>();
  const until = row?.next_allowed_at ?? null;
  return until && Date.parse(until) > now ? until : null;
}

export async function pauseTjk(
  env: Env,
  now: number = Date.now()
): Promise<string> {
  const at = new Date(now).toISOString();
  const until = new Date(now + TJK_PAUSE.minutes * 60_000).toISOString();
  await env.DB.prepare(`
    INSERT INTO refresh_state(
      pipeline_key, last_attempt_at, next_allowed_at, failure_count, last_error, updated_at
    )
    VALUES(?,?,?,1,'HTTP_429',?)
    ON CONFLICT(pipeline_key) DO UPDATE SET
      last_attempt_at = excluded.last_attempt_at,
      next_allowed_at = excluded.next_allowed_at,
      failure_count = refresh_state.failure_count + 1,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `)
    .bind(TJK_PAUSE.stateKey, at, until, at)
    .run();
  return until;
}

/*
 * Shared by one bulk run: stops handing out work after the first
 * 429 and records the pause once.
 */
export class TjkGate {
  private stopped = false;

  constructor(private readonly env: Env) {}

  get open(): boolean {
    return !this.stopped;
  }

  async report(error: unknown): Promise<void> {
    if (this.stopped || !isTjkRateLimit(error)) return;
    this.stopped = true;
    await pauseTjk(this.env);
  }
}

/* null while TJK's wait is still running: skip the run. */
export async function openTjkGate(env: Env): Promise<TjkGate | null> {
  return (await tjkPausedUntil(env)) ? null : new TjkGate(env);
}

/*
 * Small worker pool that stops taking new items once the gate
 * closes. Items not started are simply left for a later tick.
 */
export async function runThroughGate<T>(
  gate: TjkGate,
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>
): Promise<number> {
  let cursor = 0;
  let started = 0;
  async function worker(): Promise<void> {
    while (gate.open && cursor < items.length) {
      const item = items[cursor++];
      started++;
      await fn(item);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker())
  );
  return started;
}
