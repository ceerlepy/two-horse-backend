import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { FOREIGN_CONFIG, foreignRefreshTtlMs } from "../src/foreign/service";
import { fieldRaceCandidates } from "../src/field/repository";
import { turkeyDate } from "../src/shared";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const NOW = Date.parse("2026-12-20T09:00:00Z"); // 12:00 Istanbul

describe("foreign program refresh cadence", () => {
  const meeting = (time: string) => [{ raceDate: "2026-12-20", races: [{ time }] }];

  it("stays at 20 minutes when a race starts within 3 hours", () => {
    expect(foreignRefreshTtlMs(meeting("14:30"), NOW)).toBe(FOREIGN_CONFIG.ttlMs);
  });

  it("stays at 20 minutes just after a start", () => {
    expect(foreignRefreshTtlMs(meeting("11:45"), NOW)).toBe(FOREIGN_CONFIG.ttlMs);
  });

  it("refreshes hourly when the next race is far away", () => {
    expect(foreignRefreshTtlMs(meeting("21:00"), NOW)).toBe(FOREIGN_CONFIG.idleTtlMs);
  });

  it("keeps 20 minutes when nothing is stored yet", () => {
    expect(foreignRefreshTtlMs([], NOW)).toBe(FOREIGN_CONFIG.ttlMs);
  });
});

describe("field page retries", () => {
  const dir = new URL("../migrations/", import.meta.url);
  const migrations = readdirSync(dir).filter(f => f.endsWith(".sql")).sort()
    .map(f => new URL(f, dir).pathname);

  it("waits 30 minutes before retrying a failed page", async () => {
    const db = createSqliteD1(migrations);
    const env: any = { DB: db };
    const date = turkeyDate();
    const cols = (await db.prepare("PRAGMA table_info(races)").all()).results.map((c: any) => c.name);
    const minimal: Record<string, unknown> = {
      race_date: date, city: "İstanbul", race_number: 1,
      performance_url: "https://www.tjk.org/p", starts_at: null
    };
    for (const c of (await db.prepare("PRAGMA table_info(races)").all()).results as any[]) {
      if (c.notnull && c.dflt_value == null && !(c.name in minimal)) minimal[c.name] = c.type === "INTEGER" ? 0 : "x";
    }
    const keys = Object.keys(minimal).filter(k => cols.includes(k));
    const insertRace = async (n: number) => db.prepare(
      `INSERT INTO races(${keys.join(",")}) VALUES(${keys.map(() => "?").join(",")})`
    ).bind(...keys.map(k => (k === "race_number" ? n : minimal[k]))).run();
    await insertRace(1);
    await insertRace(2);

    const recent = new Date(Date.now() - 5 * 60_000).toISOString();
    const old = new Date(Date.now() - 31 * 60_000).toISOString();
    const fsCols = (await db.prepare("PRAGMA table_info(field_refresh_state)").all()).results.map((c: any) => c.name);
    expect(fsCols).toContain("last_attempt_at");
    await db.prepare(
      "INSERT INTO field_refresh_state(race_date, city, race_number, status, last_attempt_at) VALUES(?,?,?,?,?)"
    ).bind(date, "İstanbul", 1, "failed", recent).run();
    await db.prepare(
      "INSERT INTO field_refresh_state(race_date, city, race_number, status, last_attempt_at) VALUES(?,?,?,?,?)"
    ).bind(date, "İstanbul", 2, "failed", old).run();

    const candidates = await fieldRaceCandidates(env, 6);
    expect(candidates.map(c => c.raceNumber)).toEqual([2]);
  });
});
