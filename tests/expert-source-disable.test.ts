import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { createSqliteD1 } from "./helpers/sqlite-d1";

const dir = new URL("../migrations/", import.meta.url);
const DISABLE = "0056_disable_unreachable_expert_sources.sql";
const before = readdirSync(dir)
  .filter(f => f.endsWith(".sql") && f < DISABLE)
  .sort()
  .map(f => new URL(f, dir).pathname);
const SOURCES = [
  "afa", "banko_tahminler", "yaris_dergisi", "istinye_ganyan",
  "liderform", "puanli_altili_bulten", "ganyan_canavari", "horseturk"
];

describe("unreachable expert sources (owner's decision, 2026-12-19)", () => {
  it("are disabled while the readable ones stay enabled", async () => {
    const db = createSqliteD1(before);
    for (const key of SOURCES) {
      await db.prepare(
        "INSERT OR IGNORE INTO source_registry(source_key, source_name, domain, enabled) VALUES(?, ?, ?, 1)"
      ).bind(key, key, `${key}.example`).run();
      await db.prepare("UPDATE source_registry SET enabled = 1 WHERE source_key = ?").bind(key).run();
    }
    for (const statement of readFileSync(new URL(DISABLE, dir), "utf8").split(";").filter(s => s.replace(/--.*$/gm, "").trim())) {
      await db.prepare(statement).run();
    }
    const { results } = await db
      .prepare("SELECT source_key, enabled FROM source_registry ORDER BY source_key")
      .all();
    const enabled = new Map(results.map((r: any) => [r.source_key, r.enabled]));

    for (const key of ["afa", "banko_tahminler", "yaris_dergisi", "istinye_ganyan"]) {
      expect(enabled.get(key)).toBe(0);
    }
    for (const key of ["liderform", "puanli_altili_bulten", "ganyan_canavari", "horseturk"]) {
      expect(enabled.get(key)).toBe(1);
    }
  });
});
