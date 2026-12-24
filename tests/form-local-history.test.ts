import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { raceFormRuns } from "../src/form/repository";
import { formatFinishTime, mergeRuns, trackLabel } from "../src/form/local-history";
import type { HorseHistoryRun } from "../src/form/types";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const run = (raceDate: string, extra: Partial<HorseHistoryRun> = {}): HorseHistoryRun => ({
  raceDate, city: null, distanceMeters: null, track: null, finishPosition: null,
  weight: null, jockey: null, odds: null, hp: null, ...extra
});

describe("local horse history helpers", () => {
  it("labels tracks like TJK horse pages", () => {
    expect(trackLabel("Kum", "Nemli")).toBe("K:Nemli");
    expect(trackLabel("Çim", "Normal 3")).toBe("Ç:Normal 3");
    expect(trackLabel("Sentetik", null)).toBe("S:");
    expect(trackLabel(null, "Normal")).toBeNull();
  });

  it("formats seconds as TJK's Derece", () => {
    expect(formatFinishTime(84.54)).toBe("1.24.54");
    expect(formatFinishTime(59.999)).toBe("1.00.00");
    expect(formatFinishTime(null)).toBeNull();
  });

  it("keeps the first source's values, fills gaps and adds newer dates", () => {
    const merged = mergeRuns([
      new Map([["tjk:1", [run("2026-12-01", { jockey: "A.KAYA", odds: 3.2 })]]]),
      new Map([["tjk:1", [run("2026-12-01", { jockey: null, odds: 9, finishTimeSeconds: 84.5 }),
                          run("2026-11-01", { finishPosition: 4 })]]]),
      new Map([["tjk:1", [run("2026-12-20", { finishPosition: 1, jockey: "B.ER" })]]])
    ], 2);

    expect(merged.get("tjk:1")).toEqual([
      run("2026-12-20", { finishPosition: 1, jockey: "B.ER" }),
      run("2026-12-01", { jockey: "A.KAYA", odds: 3.2, finishTimeSeconds: 84.5 })
    ]);
  });
});

describe("race form from our own tables", () => {
  const dir = new URL("../migrations/", import.meta.url);
  const migrations = readdirSync(dir).filter(f => f.endsWith(".sql")).sort()
    .map(f => new URL(f, dir).pathname);

  it("shows archive and tracked runs when no TJK horse page was stored", async () => {
    const db = createSqliteD1(migrations);
    const env: any = { DB: db };
    const url = "https://www.tjk.org/TR/YarisSever/Query/ConnectedPage/AtKosuBilgileri?1=1&QueryParameter_AtId=555";

    await db.prepare(`INSERT INTO runners(race_date, city, race_number, horse_number, horse_name, horse_profile_url)
      VALUES('2026-12-24','İstanbul',3,7,'KARAYEL',?)`).bind(url).run();

    // Archived result (has time/ganyan, jockey only as id).
    await db.prepare(`INSERT INTO result_archive_races(race_code, race_date, city_id, race_number, distance_meters,
      surface, going, class_text, fetched_at) VALUES(9001,'2026-12-10',4,5,1400,'Kum','Nemli','Handikap 16','x')`).run();
    await db.prepare(`INSERT INTO result_archive_runners(race_code, race_date, horse_id, horse_number, finish_position,
      time_sec, ganyan, jockey_id, weight, hp, start_position) VALUES(9001,'2026-12-10',555,2,3,88.12,6.4,77,57,61,8)`).run();

    // Tracked race after the archive stopped (TJK 429), plus one with the same jockey id for its name.
    await db.prepare(`INSERT INTO learning_races(race_date, city, race_number, distance_meters, track, snapshot_at)
      VALUES('2026-12-20','Bursa',2,1600,'Sentetik','x')`).run();
    await db.prepare(`INSERT INTO learning_runner_features(race_date, city, race_number, horse_number, horse_name,
      jockey, weight, hp, finish_position, snapshot_at, horse_id, jockey_id)
      VALUES('2026-12-20','Bursa',2,4,'KARAYEL','A.ASLAN',58,62,1,'x','tjk-horse:555','tjk-jockey:77')`).run();
    // Today's race, not run yet: must not appear.
    await db.prepare(`INSERT INTO learning_races(race_date, city, race_number, snapshot_at)
      VALUES('2026-12-24','İstanbul',3,'x')`).run();
    await db.prepare(`INSERT INTO learning_runner_features(race_date, city, race_number, horse_number, horse_name,
      snapshot_at, horse_id) VALUES('2026-12-24','İstanbul',3,7,'KARAYEL','x','tjk-horse:555')`).run();

    const { runs } = await raceFormRuns(env, "2026-12-24", "İstanbul", 3, 6);

    expect(runs.get("tjk:555")).toEqual([
      expect.objectContaining({ raceDate: "2026-12-20", city: "Bursa", distanceMeters: 1600, track: "S:",
        finishPosition: 1, jockey: "A.ASLAN", weight: 58 }),
      expect.objectContaining({ raceDate: "2026-12-10", city: "Bursa", distanceMeters: 1400, track: "K:Nemli",
        finishPosition: 3, jockey: "A.ASLAN", odds: 6.4, finishTime: "1.28.12", startPosition: 8,
        raceClass: "Handikap 16" })
    ]);
  });
});
