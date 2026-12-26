import type {
  Env
} from "./env";

import {
  route
} from "./api/router";

import {
  refreshProgramIfDue
} from "./tjk/program-service";

import {
  refreshNextDayProgramIfDue
} from "./tjk/next-day-service";

import {
  refreshExpertsIfDue
} from "./experts/service";

import {
  refreshNextDayExpertsIfDue
} from "./experts/next-day-service";

import {
  cleanup,
  finalizeStartedRaces
} from "./history/service";

import {
  cleanupMarketSnapshots
} from "./market/repository";

import {
  refreshFieldSignalsIfDue
} from "./field/service";

import {
  capturePreRaceCandidates,
  promoteStartedCandidates
} from "./learning/snapshot-service";

import {
  cleanupLearning
} from "./learning/retention";

import {
  ingestOfficialResultsDue
} from "./results/runtime";

import {
  refreshLiveWinners
} from "./results/live-winners";

import {
  evaluatePendingSixFoldCoupons,
  evaluatePendingFiveFoldCoupons
} from "./coupons/repository";

import {
  recalibrateSixFoldProbabilities,
  recalibrateFiveFoldProbabilities
} from "./coupons/calibration";

import {
  captureCouponSnapshotsDue
} from "./coupons/capture";

import {
  refreshTrainingIfDue
} from "./training/service";

import {
  refreshForeignMeetingsIfDue
} from "./foreign/service";

import {
  refreshForeignResultsIfDue
} from "./foreign/results";

import {
  refreshValueModel
} from "./value-model/service";

import {
  logger,
  observed
} from "./observability/logger";

import {
  cleanupAiResponseCache
} from "./experts/ai-response-cache";

import {
  cleanupAskAiLog
} from "./ask/service";

import {
  cleanupMyCoupons
} from "./coupons/my-coupons";


async function runScheduledPipeline(
  env: Env
): Promise<void> {
  const started =
    Date.now();

  await observed(
    env,
    "program.refresh",
    () =>
      refreshProgramIfDue(
        env
      )
  );

  await observed(
    env,
    "program.next-day",
    () =>
      refreshNextDayProgramIfDue(
        env
      )
  );

  await observed(
    env,
    "experts.next-day",
    () =>
      refreshNextDayExpertsIfDue(
        env
      )
  );

  await observed(
    env,
    "experts.refresh",
    () =>
      refreshExpertsIfDue(
        env
      )
  );

  await observed(
    env,
    "field.refresh",
    () =>
      refreshFieldSignalsIfDue(
        env
      )
  );

  await observed(
    env,
    "foreign.refresh",
    () =>
      refreshForeignMeetingsIfDue(
        env
      )
  );

  await observed(
    env,
    "foreign.results",
    () =>
      refreshForeignResultsIfDue(
        env
      )
  );

  await observed(
    env,
    "training.refresh",
    () =>
      refreshTrainingIfDue(
        env
      )
  );

  await observed(
    env,
    "coupons.capture",
    () =>
      captureCouponSnapshotsDue(
        env
      )
  );

  /*
   * No "form.refresh" step: horse pages (AtKosuBilgileri) are no longer
   * fetched from TJK on a schedule. "Son yarışlar" is rebuilt from our own
   * results archive and tracked races (src/form/local-history.ts), which
   * already hold the same runs, and TJK forbids automated access
   * (robots.txt, Dec 2026). refreshHorseForms stays for a manual run.
   */

  await observed(
    env,
    "value-model.refresh",
    () =>
      refreshValueModel(
        env
      )
  );

  await observed(
    env,
    "learning.capture-pre-race",
    () =>
      capturePreRaceCandidates(
        env
      )
  );

  await observed(
    env,
    "learning.promote-started",
    () =>
      promoteStartedCandidates(
        env
      )
  );

  await observed(
    env,
    "history.finalize-started",
    () =>
      finalizeStartedRaces(
        env
      )
  );

  await observed(
    env,
    "results.ingest-official",
    () =>
      ingestOfficialResultsDue(
        env
      )
  );

  await observed(
    env,
    "results.live-winners",
    () =>
      refreshLiveWinners(
        env
      )
  );

  await observed(
    env,
    "coupons.evaluate",
    () =>
      evaluatePendingSixFoldCoupons(
        env
      )
  );

  await observed(
    env,
    "coupons.recalibrate",
    () =>
      recalibrateSixFoldProbabilities(
        env
      )
  );

  await observed(
    env,
    "coupons.evaluate.fivefold",
    () =>
      evaluatePendingFiveFoldCoupons(
        env
      )
  );

  await observed(
    env,
    "coupons.recalibrate.fivefold",
    () =>
      recalibrateFiveFoldProbabilities(
        env
      )
  );

  await observed(
    env,
    "market.cleanup",
    () =>
      cleanupMarketSnapshots(
        env
      )
  );

  await observed(
    env,
    "learning.cleanup",
    () =>
      cleanupLearning(
        env
      )
  );

  await observed(
    env,
    "history.cleanup",
    () =>
      cleanup(
        env
      )
  );

  await observed(
    env,
    "ai-cache.cleanup",
    () =>
      cleanupAiResponseCache(
        env
      )
  );

  await observed(
    env,
    "ask-ai-log.cleanup",
    () =>
      cleanupAskAiLog(
        env
      )
  );

  await observed(
    env,
    "my-coupons.cleanup",
    () =>
      cleanupMyCoupons(
        env
      )
  );

  logger.info(
    env,
    "cron.run.complete",
    {
      durationMs:
        Date.now() -
        started
    }
  );
}


export default {
  fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ) {
    return route(
      request,
      env,
      ctx
    );
  },

  async scheduled(
    _controller:
      ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ) {
    ctx.waitUntil(
      runScheduledPipeline(
        env
      )
    );
  }
};
