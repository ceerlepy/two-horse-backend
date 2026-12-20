import { describe, expect, it } from "vitest";

import { ARCHIVE_CONFIG, pendingArchiveDates } from "../src/value-model/archive-service";

describe("result archive retry", () => {
  function envWith(rows: any[]) {
    return {
      DB: {
        prepare: () => ({ all: async () => ({ results: rows }) })
      }
    } as any;
  }
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  const doneUntil = (from: string, to: string) => {
    const out: any[] = [];
    for (let d = new Date(from + "T00:00:00Z"); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
      out.push({ race_date: d.toISOString().slice(0, 10), status: "done", attempts: 1, updated_at: hoursAgo(100), revision: ARCHIVE_CONFIG.revision });
    }
    return out;
  };

  it("retries a date that used up its attempts once the long wait has passed", async () => {
    const rows = doneUntil(ARCHIVE_CONFIG.backfillStart, "2026-12-16");
    rows.push({ race_date: "2026-12-17", status: "failed", attempts: ARCHIVE_CONFIG.maxAttempts, updated_at: hoursAgo(ARCHIVE_CONFIG.exhaustedRetryHours + 1) });
    rows.push({ race_date: "2026-12-18", status: "failed", attempts: ARCHIVE_CONFIG.maxAttempts, updated_at: hoursAgo(2) });

    const pending = await pendingArchiveDates(envWith(rows), 4, "2026-12-19", 12);

    expect(pending).toEqual(["2026-12-17"]);
  });
});
