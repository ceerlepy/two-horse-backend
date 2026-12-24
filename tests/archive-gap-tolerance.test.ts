import { describe, expect, it } from "vitest";

import { ARCHIVE_CONFIG, coverageFrom } from "../src/value-model/archive-service";
import { addDays } from "../src/value-model/cities";

const TODAY = "2026-12-24";

function doneFrom(start: string, missing: string[] = []): Set<string> {
  const out = new Set<string>();
  for (let d = start; d < TODAY; d = addDays(d, 1)) if (!missing.includes(d)) out.add(d);
  return out;
}

describe("archive coverage with recent gaps", () => {
  it("covers from the backfill start when nothing is missing", () => {
    const c = coverageFrom(doneFrom("2026-01-01"), TODAY);
    expect(c.completeFrom).toBe("2026-01-01");
    expect(c.missingRecent).toEqual([]);
  });

  it("tolerates the days TJK refused in the last two weeks and reports them", () => {
    const missing = ["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21", "2026-12-23"];
    const c = coverageFrom(doneFrom("2026-01-01", missing), TODAY);
    expect(c.completeFrom).toBe("2026-01-01");
    expect(c.missingRecent).toEqual([...missing].reverse());
  });

  it("stops at an older gap, outside the tolerated window", () => {
    const old = addDays(TODAY, -ARCHIVE_CONFIG.recentGapDays - 1);
    const c = coverageFrom(doneFrom("2026-01-01", [old]), TODAY);
    expect(c.completeFrom).toBe(addDays(old, 1));
  });

  it("covers nothing when the archive is empty", () => {
    expect(coverageFrom(new Set(), TODAY).completeFrom).toBeNull();
  });
});
