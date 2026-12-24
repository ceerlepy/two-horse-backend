import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  decodeWindows1254, matchHorseIds, normaliseName, parseProgramPage, tomorrowCities
} from "../src/sporx/next-day-program";
import { nextDaySource } from "../src/tjk/next-day-service";
import type { TjkProgramInput } from "../src/types/models";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const fixture = (name: string) =>
  decodeWindows1254(new Uint8Array(readFileSync(new URL(`./fixtures/sporx/${name}`, import.meta.url))));

describe("Sporx next-day program", () => {
  it("decodes Turkish letters from windows-1254", () => {
    expect(decodeWindows1254(new Uint8Array([0xdd, 0x73, 0x74, 0x61, 0x6e, 0x62, 0x75, 0x6c, 0xfd]))).toBe("İstanbulı");
  });

  it("finds tomorrow's domestic cities and skips Karma and foreign tracks", () => {
    expect(tomorrowCities(fixture("nav-2026-12-24.html")).map(c => c.name)).toEqual(["Bursa", "İzmir"]);
  });

  it("parses races and runners from a program page", () => {
    const meeting = parseProgramPage(fixture("program-2026-12-26-istanbul.html"), "İstanbul")!;
    expect(meeting.races.map(r => r.raceNumber)).toEqual([1, 2]);
    expect(meeting.races[0]).toMatchObject({ time: "17:15", distanceMeters: 1400, track: "Sentetik" });
    expect(meeting.races[0].runners[0]).toMatchObject({
      number: 1, name: "BAY CAVALLO", jockey: "E.AKPINAR", weight: 58, hp: null, horseProfileUrl: null
    });
    expect(meeting.races[0].runners[2].name).toBe("LADY BEGÜM");
  });

  it("returns nothing for a page without races", () => {
    expect(parseProgramPage("<html><body>yok</body></html>", "Bursa")).toBeNull();
  });

  it("matches horses to our TJK ids by name, but not ambiguous names", async () => {
    const dir = new URL("../migrations/", import.meta.url);
    const db = createSqliteD1(readdirSync(dir).filter(f => f.endsWith(".sql")).sort().map(f => new URL(f, dir).pathname));
    await db.prepare(`INSERT INTO learning_races(race_date, city, race_number, snapshot_at) VALUES('2026-12-20','Bursa',1,'x')`).run();
    for (const [n, name, id] of [[1, "BAY TAYLAN (2)", "tjk-horse:11"], [2, "ÇİFTE", "tjk-horse:21"], [3, "ÇİFTE", "tjk-horse:22"]] as const) {
      await db.prepare(`INSERT INTO learning_runner_features(race_date, city, race_number, horse_number, horse_name, snapshot_at, horse_id)
        VALUES('2026-12-20','Bursa',1,?,?,'x',?)`).bind(n, name, id).run();
    }
    const runner = (name: string) => ({ number: 1, name, jockey: null, weight: null, hp: null, agfPercent: null,
      recentFormRaw: null, horseProfileUrl: null, jockeyProfileUrl: null });
    const program: TjkProgramInput = { meetings: [{ city: "Bursa", races: [{ raceNumber: 1, time: null,
      distanceMeters: null, track: null, runners: [runner("Bay Taylan"), runner("ÇİFTE"), runner("YENİ AT")] }] }] };
    await matchHorseIds({ DB: db } as any, program);
    const urls = program.meetings[0].races[0].runners.map(r => r.horseProfileUrl);
    expect(urls[0]).toContain("QueryParameter_AtId=11");
    expect(urls.slice(1)).toEqual([null, null]);
  });

  it("normalises the gate suffix today's card adds", () => {
    expect(normaliseName("BAY TAYLAN (2)")).toBe("BAY TAYLAN");
  });

  it("stays on TJK unless the source is set to sporx", () => {
    expect(nextDaySource({})).toBe("tjk");
    expect(nextDaySource({ NEXT_DAY_PROGRAM_SOURCE: "bilinmeyen" })).toBe("tjk");
    expect(nextDaySource({ NEXT_DAY_PROGRAM_SOURCE: "sporx" })).toBe("sporx");
  });
});
