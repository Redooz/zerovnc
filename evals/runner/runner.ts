import { extractSegment } from "../fixtures/schema.ts";
import {
  assertReliabilityIndependence,
  buildTrialSchedule,
  prepareRunPlan,
  resolveTiming,
} from "./plan.ts";
import { pollUntilTerminal } from "./polling.ts";
import { buildEvalReport } from "./report.ts";
import type { EvalReport, TrialReport } from "./report-types.ts";
import { emitTrialTelemetry } from "./telemetry.ts";
import { buildPolledTrialReport } from "./trial-grading.ts";
import { checkDesktopForTrial, resetDesktopForTrial, submitTrialTask } from "./trial-steps.ts";
import type { EvalOptions, ExecutedTrial, RunPlan, ScheduledTrial, Timing } from "./types.ts";

export {
  CHALLENGE_POLL_MS,
  CHALLENGE_TASK_LIMIT_MS,
  DEFAULT_RELIABILITY_PROFILE,
} from "./plan.ts";
export type { EvalReport, PreRegistrationHeader, TrialReport } from "./report-types.ts";
export type { EvalMode, EvalOptions, TrialOrder } from "./types.ts";

export async function runEvaluation(options: EvalOptions): Promise<EvalReport> {
  const plan = prepareRunPlan(options);
  const warnings = [...plan.warnings];
  if (plan.mode === "reliability") await assertReliabilityIndependence(options, warnings);
  const timing = resolveTiming(options);
  const schedule = buildTrialSchedule(options.fixtures, plan.profile.n, plan.trialOrder);
  const trials = await executeTrials(schedule, options, plan, timing, warnings);
  return buildEvalReport(options, plan, trials, warnings);
}

async function executeTrials(
  schedule: readonly ScheduledTrial[],
  options: EvalOptions,
  plan: RunPlan,
  timing: Timing,
  warnings: string[],
): Promise<TrialReport[]> {
  const trials: TrialReport[] = [];
  for (const item of schedule) {
    const { report, rawTaskId } = await runOneTrial(item, options, timing);
    await emitTrialTelemetry(report, rawTaskId, options, plan, warnings);
    trials.push(report);
  }
  return trials;
}

async function runOneTrial(
  item: ScheduledTrial,
  options: EvalOptions,
  timing: Timing,
): Promise<ExecutedTrial> {
  const { loaded, trialIndex } = item;
  const segment = extractSegment(loaded.fixture);

  const resetFailure = await resetDesktopForTrial(loaded, trialIndex, segment, options, timing);
  if (resetFailure !== null) return { report: resetFailure, rawTaskId: null };

  const started = timing.now();
  const submitted = await submitTrialTask(loaded, trialIndex, segment, started, options, timing);
  if ("report" in submitted) return { report: submitted.report, rawTaskId: null };

  const polled = await pollUntilTerminal(options.agent, submitted.taskId, started, timing, options.secrets);
  const evidence = await checkDesktopForTrial(loaded, options);
  const report = buildPolledTrialReport({
    loaded,
    trialIndex,
    segment,
    taskId: submitted.taskId,
    polled,
    evidence,
    deadlineMs: timing.deadlineMs,
    secrets: options.secrets,
  });
  return { report, rawTaskId: submitted.taskId };
}
