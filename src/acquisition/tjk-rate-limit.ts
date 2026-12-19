import type { Env } from "../env";
import { acquireCfContentHtml } from "./cloudflare-html";
import type { AcquiredHtml } from "./types";

/*
 * TJK's CDN started answering its dated pages (daily results, a given
 * day's program) with HTTP 429 + retry-after 1800 in mid-December 2026,
 * also to IPs that had never asked before. Browser Run fetches still got
 * the result pages through (official results kept labelling races), so
 * HTTP-only paths fall back to one Browser Run /content fetch, but only
 * on a 429: every other day stays plain HTTP and costs nothing extra.
 */
export function isRateLimited(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /^HTTP_429\b/.test(message);
}

export async function httpThenBrowserOn429<T>(
  http: () => Promise<T>,
  browser: () => Promise<T>
): Promise<T> {
  try {
    return await http();
  } catch (error) {
    if (!isRateLimited(error)) throw error;
    return browser();
  }
}

export function browserTjkHtml(env: Env, url: string): Promise<AcquiredHtml> {
  return acquireCfContentHtml(env, url);
}
