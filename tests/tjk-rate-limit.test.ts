import { afterEach, describe, expect, it, vi } from "vitest";

import { httpThenBrowserOn429, isRateLimited } from "../src/acquisition/tjk-rate-limit";
import { extractTjkProgramForDate } from "../src/tjk/extraction-pipeline";
import { ARCHIVE_CONFIG, pendingArchiveDates } from "../src/value-model/archive-service";

afterEach(() => vi.unstubAllGlobals());

describe("TJK 429 fallback", () => {
  it("goes to the browser only on a 429", async () => {
    const browser = vi.fn(async () => "browser");
    expect(isRateLimited(new Error("HTTP_429:https://www.tjk.org/x"))).toBe(true);
    expect(isRateLimited(new Error("HTTP_404:https://www.tjk.org/x"))).toBe(false);

    await expect(httpThenBrowserOn429(async () => "http", browser)).resolves.toBe("http");
    await expect(httpThenBrowserOn429(async () => { throw new Error("HTTP_500:u"); }, browser))
      .rejects.toThrow("HTTP_500");
    expect(browser).not.toHaveBeenCalled();

    await expect(httpThenBrowserOn429(async () => { throw new Error("HTTP_429:u"); }, browser))
      .resolves.toBe("browser");
    expect(browser).toHaveBeenCalledTimes(1);
  });

  it("reads tomorrow's master page through Browser Run when TJK answers 429", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 429 })));
    const empty = `<html><body>${"<!-- yok -->".repeat(200)}</body></html>`;
    const quickAction = vi.fn(async () =>
      new Response(JSON.stringify({ success: true, result: empty }), { status: 200 })
    );
    const env: any = { BROWSER: { quickAction }, AI: { run: vi.fn() } };

    const result = await extractTjkProgramForDate(env, "2026-12-20");

    expect(result.program).toBeNull();
    expect(quickAction).toHaveBeenCalledTimes(1);
    expect(quickAction.mock.calls[0][0]).toBe("content");
  });
});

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
