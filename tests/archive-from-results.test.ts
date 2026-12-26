import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { parseOfficialResultsHtml } from "../src/results/parser";
import { archiveFromResultsPage, markArchiveDateIfComplete } from "../src/value-model/archive-service";
import { createSqliteD1 } from "./helpers/sqlite-d1";

/* The same TJK city results page the evening label step reads. */
const html = gunzipSync(
  readFileSync(new URL("./fixtures/tjk-results-adana-2026-09-20.html.gz", import.meta.url))
).toString("utf-8");

function db() {
  const dir = new URL("../migrations/", import.meta.url);
  return createSqliteD1(readdirSync(dir).filter(f => f.endsWith(".sql")).sort().map(f => new URL(f, dir).pathname));
}

async function card(env: any, races: number) {
  for (let n = 1; n <= races; n++) {
    await env.DB.prepare(`INSERT INTO races(race_date, city, race_number) VALUES('2026-09-20','Adana',?)`).bind(n).run();
  }
}

describe("archive from the evening results page", () => {
  it("is the page the label step already parses", () => {
    expect(parseOfficialResultsHtml(html, "Adana", "2026-09-20").races.length).toBeGreaterThan(0);
  });

  it("stores time, ganyan, gate and speed figure, then marks the date archived", async () => {
    const env: any = { DB: db() };
    const races = parseOfficialResultsHtml(html, "Adana", "2026-09-20").races.length;
    await card(env, races);

    const out = await archiveFromResultsPage(env, "2026-09-20", 1, html);
    expect(out.races).toBe(races);
    expect(out.dateComplete).toBe(true);

    const stored = (await env.DB.prepare(`SELECT COUNT(*) n, SUM(time_sec IS NOT NULL) t, SUM(ganyan IS NOT NULL) g,
      SUM(start_position IS NOT NULL) s, SUM(fig IS NOT NULL) f FROM result_archive_runners WHERE race_date='2026-09-20'`).first()) as any;
    expect(stored.n).toBe(out.runners);
    expect(stored.t).toBeGreaterThan(0);
    expect(stored.g).toBeGreaterThan(0);
    expect(stored.s).toBeGreaterThan(0);
    expect(stored.f).toBeGreaterThan(0);

    const date = (await env.DB.prepare(`SELECT status, meetings FROM result_archive_dates WHERE race_date='2026-09-20'`).first()) as any;
    expect(date).toEqual({ status: "done", meetings: 1 });

    // Running again (a later tick) changes nothing.
    await archiveFromResultsPage(env, "2026-09-20", 1, html);
    expect(((await env.DB.prepare(`SELECT COUNT(*) n FROM result_archive_runners`).first()) as any).n).toBe(out.runners);
  });

  it("leaves the date pending while another meeting of that day is missing", async () => {
    const env: any = { DB: db() };
    const races = parseOfficialResultsHtml(html, "Adana", "2026-09-20").races.length;
    await card(env, races);
    await env.DB.prepare(`INSERT INTO races(race_date, city, race_number) VALUES('2026-09-20','Bursa',1)`).run();

    expect((await archiveFromResultsPage(env, "2026-09-20", 1, html)).dateComplete).toBe(false);
    expect(await env.DB.prepare(`SELECT * FROM result_archive_dates`).first()).toBeNull();
  });

  it("refuses a page without starters, so the run shows it", async () => {
    const env: any = { DB: db() };
    await expect(archiveFromResultsPage(env, "2026-09-20", 1, "<body></body>")).rejects.toThrow("ARCHIVE_FROM_RESULTS_EMPTY");
    expect(await markArchiveDateIfComplete(env, "2026-09-20")).toBe(false);
  });
});
