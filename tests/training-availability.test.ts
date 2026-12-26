import { describe, expect, it } from "vitest";

import { toCompactMeetings } from "../src/api/compact-projection";
import {
  TRAINING_AVAILABILITY,
  loadFreshTrainingRaces,
  markTrainingAvailable,
  trainingRaceKey
} from "../src/training/availability";

const race = (city: string, number: number) => ({
  race_date: "2026-12-26",
  city,
  race_number: number,
  runners: []
});

describe("training tab availability", () => {
  it("flags only races with fresh stored gallops", () => {
    const [meeting] = markTrainingAvailable(
      [{ city: "Bursa", races: [race("Bursa", 1), race("Bursa", 2)] }],
      new Set([trainingRaceKey("Bursa", 2)])
    );

    expect(meeting.races[0]).not.toHaveProperty("trainingAvailable");
    expect(meeting.races[1].trainingAvailable).toBe(true);
  });

  it("hides every tab when nothing is fresh", () => {
    const [meeting] = markTrainingAvailable(
      [{ city: "Bursa", races: [race("Bursa", 1)] }],
      new Set()
    );

    expect(meeting.races[0]).not.toHaveProperty("trainingAvailable");
  });

  it("keeps the flag in the compact /api/today shape", () => {
    const [meeting] = toCompactMeetings(
      markTrainingAvailable(
        [{ city: "Bursa", races: [race("Bursa", 1)] }],
        new Set([trainingRaceKey("Bursa", 1)])
      )
    ) as any[];

    expect(meeting.races[0].trainingAvailable).toBe(true);
  });

  it("asks D1 for gallops within the fresh window of race day", async () => {
    let bound: unknown[] = [];
    const env = {
      DB: {
        prepare: () => ({
          bind: (...args: unknown[]) => {
            bound = args;
            return {
              all: async () => ({ results: [{ city: "İzmir", race_number: 3 }] })
            };
          }
        })
      }
    } as any;

    const fresh = await loadFreshTrainingRaces(env, "2026-12-26");

    expect(bound).toEqual(["2026-12-26", `-${TRAINING_AVAILABILITY.freshWithinDays} days`]);
    expect(fresh.has(trainingRaceKey("İzmir", 3))).toBe(true);
  });
});
