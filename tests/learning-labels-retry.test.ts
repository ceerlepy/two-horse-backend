import { describe, expect, it } from "vitest";

import { attachMeetingResultsToLearning } from "../src/results/learning-labels";

/*
 * Minimal D1 fake: learning_runner_features rows keyed by horse number,
 * write-once finish_position like the real UPDATE ... IS NULL guard.
 */
function fakeEnv(frozen: Array<{ horse_number: number; horse_name: string }>) {
  const finish = new Map<number, number | null>(frozen.map(r => [r.horse_number, null]));
  const statement = (sql: string) => ({
    sql,
    values: [] as unknown[],
    bind(...values: unknown[]) {
      this.values = values;
      return this;
    },
    async all() {
      return { results: frozen };
    },
    async run() {
      return { meta: { changes: 0 } };
    }
  });
  return {
    finish,
    env: {
      DB: {
        prepare: statement,
        async batch(statements: Array<{ sql: string; values: unknown[] }>) {
          return statements.map(s => {
            if (s.sql.includes("UPDATE learning_runner_features")) {
              const [position, , , , , horse] = s.values as [number, string, string, string, number, number];
              if (finish.get(horse) == null) {
                finish.set(horse, position);
                return { meta: { changes: 1 } };
              }
            }
            return { meta: { changes: 0 } };
          });
        }
      }
    } as any
  };
}

const result: any = {
  raceDate: "2026-12-18",
  city: "Adana",
  races: [{
    raceNumber: 1,
    runners: [
      { horseNumber: 1, horseName: "KARAYEL", finishPosition: 2 },
      { horseNumber: 2, horseName: "POYRAZ", finishPosition: 1 }
    ]
  }]
};

describe("official result labels on a retried meeting", () => {
  it("counts runners only the first time, so priors are not rebuilt for nothing", async () => {
    const { env, finish } = fakeEnv([
      { horse_number: 1, horse_name: "KARAYEL" },
      { horse_number: 2, horse_name: "POYRAZ" }
    ]);

    const first = await attachMeetingResultsToLearning(env, result);
    expect(first).toMatchObject({ labelledRaces: 1, labelledRunners: 2 });
    expect(finish.get(2)).toBe(1);

    const retry = await attachMeetingResultsToLearning(env, result);
    expect(retry).toMatchObject({ labelledRaces: 0, labelledRunners: 0 });
    expect(finish.get(2)).toBe(1);
  });
});
