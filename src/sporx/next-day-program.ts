import * as cheerio from "cheerio";

import type { Env } from "../env";
import type { MeetingInput, RaceInput, RunnerInput, TjkProgramInput } from "../types/models";
import { DOMESTIC_CITIES } from "../value-model/cities";

/*
 * Tomorrow's domestic card from Sporx (www.sporx.com/at-yarisi-programi),
 * as an alternative to TJK's dated program page, which TJK refuses to us
 * since 16 Dec 2026.
 *
 * OFF unless env.NEXT_DAY_PROGRAM_SOURCE is "sporx". Not to be switched on
 * before Sporx has agreed in writing: its legal notice forbids reuse
 * without credit, and its robots.txt names scraper and AI bots it shuts
 * out. When used, the card must credit Sporx.
 *
 * What Sporx gives on this page: race number, time, distance, surface,
 * horse number and name, jockey, weight. Not given: HP, "son 6", gate and
 * TJK page links, so tomorrow's horses are matched to our own TJK horse
 * ids by name (see matchHorseIds) for the recent-runs screen.
 *
 * Requests: one navigation page plus one page per domestic meeting,
 * at the next-day refresh cadence (every 3 hours from noon).
 */

export const SPORX_CONFIG = {
  baseUrl: "https://www.sporx.com",
  navPath: "/at-yarisi-muhtemeller",
  userAgent: "TwoHorseBot/1.0 (+https://twohorse.app)",
  timeoutMs: 15_000
} as const;

export const SPORX_CREDIT = "Kaynak: Sporx";

/* Sporx serves windows-1254; only these bytes differ from Latin-1. */
const CP1254: Record<number, string> = {
  0x80: "€", 0x82: "‚", 0x83: "ƒ", 0x84: "„", 0x85: "…", 0x86: "†", 0x87: "‡", 0x88: "ˆ",
  0x89: "‰", 0x8a: "Š", 0x8b: "‹", 0x8c: "Œ", 0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”",
  0x95: "•", 0x96: "–", 0x97: "—", 0x98: "˜", 0x99: "™", 0x9a: "š", 0x9b: "›", 0x9c: "œ",
  0x9f: "Ÿ", 0xd0: "Ğ", 0xdd: "İ", 0xde: "Ş", 0xf0: "ğ", 0xfd: "ı", 0xfe: "ş"
};

export function decodeWindows1254(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += CP1254[byte] ?? String.fromCharCode(byte);
  return out;
}

async function fetchPage(path: string): Promise<string | null> {
  const response = await fetch(SPORX_CONFIG.baseUrl + path, {
    headers: { "user-agent": SPORX_CONFIG.userAgent },
    signal: AbortSignal.timeout(SPORX_CONFIG.timeoutMs)
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`SPORX_HTTP_${response.status}:${path}`);
  return decodeWindows1254(new Uint8Array(await response.arrayBuffer()));
}

const CITY_BY_NAME = new Map(
  DOMESTIC_CITIES.map(city => [city.name.toLocaleLowerCase("tr-TR"), city])
);

/* Domestic cities Sporx's navigation marks "Yarın" (tomorrow). Karma is not a meeting of ours. */
export function tomorrowCities(navHtml: string): typeof DOMESTIC_CITIES {
  const $ = cheerio.load(navHtml);
  const out = new Map<number, (typeof DOMESTIC_CITIES)[number]>();
  $("a").each((_, link) => {
    const after = String(link.next && "data" in link.next ? link.next.data : "");
    if (!/Yarın/.test(after)) return;
    const city = CITY_BY_NAME.get($(link).text().trim().toLocaleLowerCase("tr-TR"));
    if (city) out.set(city.id, city);
  });
  return [...out.values()];
}

const SURFACES = ["Sentetik", "Kum", "Çim"];

function parseNumber(text: string): number | null {
  const value = Number(text.replace(",", ".").replace(/[^\d.]/g, ""));
  return Number.isFinite(value) && value > 0 ? value : null;
}

function parseRunner($: cheerio.CheerioAPI, row: any): RunnerInput | null {
  const label = $(row).find(".ay-horse-name strong").text().trim();
  const match = /^(\d+)\s*-\s*(.+)$/.exec(label);
  if (!match) return null;
  return {
    number: Number(match[1]),
    name: match[2].trim(),
    jockey: $(row).find(".ay-horse-jockey").text().trim() || null,
    weight: parseNumber($(row).find(".ay-horse-value").text()),
    hp: null,
    agfPercent: null,
    recentFormRaw: null,
    horseProfileUrl: null,
    jockeyProfileUrl: null
  };
}

/* One city's program page: /at-yarisi-programi/<yyyy-mm-dd>/<city>. */
export function parseProgramPage(html: string, city: string): MeetingInput | null {
  const $ = cheerio.load(html);
  const races: RaceInput[] = [];
  $("article.ay-race").each((_, article) => {
    const raceNumber = Number(/(\d+)/.exec($(article).find(".ay-race-head h2").text())?.[1]);
    const head = $(article).find(".ay-race-head span").text();
    const runners = $(article).find("tr.ay-horse").toArray()
      .map(row => parseRunner($, row))
      .filter((runner): runner is RunnerInput => runner !== null);
    if (!Number.isInteger(raceNumber) || !runners.length) return;
    races.push({
      raceNumber,
      time: /(\d{1,2}:\d{2})/.exec(head)?.[1] ?? null,
      distanceMeters: parseNumber(/(\d+)\s*m/.exec(head)?.[1] ?? ""),
      track: SURFACES.find(surface => head.includes(surface)) ?? null,
      runners
    });
  });
  return races.length ? { city, races } : null;
}

/*
 * Tomorrow's horses carry no TJK link on Sporx. A name we have seen in our
 * own tracked races or stored horse pages gives the TJK horse id, written
 * as the same TJK horse-page link today's card carries, so the recent-runs
 * screen finds the horse. That link is a key here and is never fetched.
 * Names seen with two different ids are left unmatched.
 */
export async function matchHorseIds(env: Env, program: TjkProgramInput): Promise<void> {
  const runners = program.meetings.flatMap(m => m.races.flatMap(r => r.runners));
  const names = [...new Set(runners.map(r => normaliseName(r.name)))];
  if (!names.length) return;
  const rows = (await env.DB.prepare(`
    SELECT DISTINCT horse_name AS name, substr(horse_id, 11) AS id
      FROM learning_runner_features WHERE horse_id LIKE 'tjk-horse:%'
    UNION
    SELECT DISTINCT horse_name, substr(horse_key, 5)
      FROM horse_form_history WHERE horse_key LIKE 'tjk:%'
  `).all<any>()).results ?? [];
  const wanted = new Set(names);
  const idsByName = new Map<string, Set<string>>();
  for (const row of rows) {
    const name = normaliseName(String(row.name));
    if (!wanted.has(name)) continue;
    idsByName.set(name, (idsByName.get(name) ?? new Set()).add(String(row.id)));
  }
  const idByName = new Map(
    [...idsByName].filter(([, ids]) => ids.size === 1).map(([name, ids]) => [name, [...ids][0]])
  );
  for (const runner of runners) {
    const id = idByName.get(normaliseName(runner.name));
    if (id) {
      runner.horseProfileUrl =
        `https://www.tjk.org/TR/YarisSever/Query/ConnectedPage/AtKosuBilgileri?1=1&QueryParameter_AtId=${id}`;
    }
  }
}

/* "BAY TAYLAN (2)" (today's card adds the gate) and "Bay Taylan" match. */
export function normaliseName(name: string): string {
  return name.replace(/\s*\(\d+\)\s*$/, "").trim().toLocaleUpperCase("tr-TR");
}

/* Same contract as extractTjkProgramForDate, for next-day-service. */
export async function extractSporxProgramForDate(
  env: Env,
  isoDate: string
): Promise<{ program: TjkProgramInput | null }> {
  const nav = await fetchPage(SPORX_CONFIG.navPath);
  const meetings: MeetingInput[] = [];
  for (const city of tomorrowCities(nav ?? "")) {
    const html = await fetchPage(`/at-yarisi-programi/${isoDate}/${city.key.toLowerCase()}`);
    const meeting = html ? parseProgramPage(html, city.name) : null;
    if (meeting) meetings.push(meeting);
  }
  if (!meetings.length) return { program: null };
  const program: TjkProgramInput = { raceDate: isoDate, meetings };
  await matchHorseIds(env, program);
  return { program };
}
