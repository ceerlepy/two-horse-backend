import { afterEach, describe, expect, it, vi } from "vitest";

import { TJK_IDMAN_FETCH } from "../src/acquisition/tjk-idman";
import { getRaceTraining, refreshTrainingIfDue } from "../src/training/service";
import { refreshGallops } from "../src/value-model/gallops";

/* D1 stub: no stored training for the race; anything else is a bug. */
function envWithoutStoredTraining() {
  return {
    DB: {
      prepare: (sql: string) => ({
        bind: () => ({
          first: async () => {
            if (/race_training_state/.test(sql)) return null;
            throw new Error(`unexpected query: ${sql}`);
          },
          all: async () => {
            throw new Error(`unexpected query: ${sql}`);
          },
          run: async () => {
            throw new Error(`unexpected write: ${sql}`);
          }
        })
      })
    }
  } as any;
}

describe("TJK idman fetching switched off", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is off by owner decision", () => {
    expect(TJK_IDMAN_FETCH.enabled).toBe(false);
  });

  it("skips the race training cron step without touching D1 or TJK", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await expect(refreshTrainingIfDue({} as any)).resolves.toEqual({
      attempted: 0,
      succeeded: 0,
      disabled: true
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("skips the model's gallop refresh and backfill", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await expect(refreshGallops({} as any)).resolves.toEqual({
      fetched: 0,
      failed: 0,
      disabled: true
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not fetch on demand when the race has no stored training", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const result = await getRaceTraining(envWithoutStoredTraining(), "2026-12-26", "Bursa", 1);

    expect(result.status).toBe("unavailable");
    expect(result.horses).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
