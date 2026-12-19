import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  TJK_PAUSE,
  isTjkRateLimit,
  openTjkGate,
  pauseTjk,
  runThroughGate,
  tjkPausedUntil
} from "../src/acquisition/tjk-pause";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const dir = new URL("../migrations/", import.meta.url);
const migrations = readdirSync(dir)
  .filter(f => f.endsWith(".sql"))
  .sort()
  .map(f => new URL(f, dir).pathname);

function env(): any {
  return { DB: createSqliteD1(migrations) };
}

const rateLimited = new Error('HTTP_429:{"finalUrl":"https://www.tjk.org/x"}');

describe("TJK bulk pause", () => {
  it("recognises only TJK's 429 answer", () => {
    expect(isTjkRateLimit(rateLimited)).toBe(true);
    expect(isTjkRateLimit(new Error("HTTP_500:{}"))).toBe(false);
    expect(isTjkRateLimit(new Error("FORM_TABLE_NOT_FOUND"))).toBe(false);
  });

  it("holds bulk jobs for the wait TJK asks for, then lets them run", async () => {
    const e = env();
    const now = Date.parse("2026-12-19T20:00:00Z");
    expect(await tjkPausedUntil(e, now)).toBeNull();

    await pauseTjk(e, now);
    expect(await tjkPausedUntil(e, now + 29 * 60_000)).not.toBeNull();
    expect(await tjkPausedUntil(e, now + TJK_PAUSE.minutes * 60_000 + 1)).toBeNull();
  });

  it("stops handing out work after the first 429 and records the pause", async () => {
    const e = env();
    const gate = (await openTjkGate(e))!;
    const tried: number[] = [];

    const started = await runThroughGate(gate, [1, 2, 3, 4, 5, 6], 1, async n => {
      tried.push(n);
      if (n === 2) await gate.report(rateLimited);
    });

    expect(tried).toEqual([1, 2]);
    expect(started).toBe(2);
    expect(await openTjkGate(e)).toBeNull();
  });

  it("keeps going on other failures", async () => {
    const e = env();
    const gate = (await openTjkGate(e))!;
    const started = await runThroughGate(gate, [1, 2, 3], 2, async () => {
      await gate.report(new Error("HTTP_500:{}"));
    });
    expect(started).toBe(3);
    expect(await openTjkGate(e)).not.toBeNull();
  });
});
