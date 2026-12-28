import { toAgentSubmission, type LoadedFixture, type Segment } from "../fixtures/schema.ts";
import type { AppStateEvidence } from "../graders/app-state.ts";
import type { ExecutionEvidence } from "../graders/index.ts";
import { redactText } from "../redaction.ts";
import { describeError } from "./poll-errors.ts";
import type { TrialReport } from "./report-types.ts";
import { buildGradedTrialReport, buildResetFailedTrialReport } from "./trial-grading.ts";
import type { EvalOptions, Timing } from "./types.ts";

export type SubmitTrialResult = { readonly taskId: string } | { readonly report: TrialReport };

export async function resetDesktopForTrial(
  loaded: LoadedFixture,
  trialIndex: number,
  segment: Segment,
  options: EvalOptions,
  timing: Timing,
): Promise<TrialReport | null> {
  if (options.desktop === null) return null;
  const resetStarted = timing.now();
  try {
    await options.desktop.reset({ locale: loaded.fixture.locale, app: loaded.fixture.app });
    return null;
  } catch (error) {
    const execution: ExecutionEvidence = {
      deadlineMs: timing.deadlineMs,
      elapsedMs: timing.now() - resetStarted,
      timedOut: false,
      resetFailed: true,
      resetError: redactText(describeError(error), options.secrets),
    };
    return buildResetFailedTrialReport(loaded, trialIndex, segment, execution, options.secrets);
  }
}

export async function submitTrialTask(
  loaded: LoadedFixture,
  trialIndex: number,
  segment: Segment,
  started: number,
  options: EvalOptions,
  timing: Timing,
): Promise<SubmitTrialResult> {
  try {
    const taskId = await options.agent.submit(toAgentSubmission(loaded.fixture, options.access));
    return { taskId };
  } catch (error) {
    const submitError = redactText(describeError(error), options.secrets);
    const execution: ExecutionEvidence = {
      deadlineMs: timing.deadlineMs,
      elapsedMs: timing.now() - started,
      timedOut: false,
      submitFailed: true,
      submitError,
    };
    return {
      report: buildGradedTrialReport({
        loaded,
        trialIndex,
        segment,
        taskId: null,
        outcome: { status: "not_accepted", summary: submitError },
        evidence: { kind: "unavailable", reason: "task was not accepted" },
        execution,
        pollErrors: [],
        secrets: options.secrets,
      }),
    };
  }
}

export async function checkDesktopForTrial(
  loaded: LoadedFixture,
  options: EvalOptions,
): Promise<AppStateEvidence> {
  if (options.desktop === null) {
    return { kind: "unavailable", reason: "no desktop checker configured" };
  }
  try {
    return await options.desktop.check(loaded.raw);
  } catch (error) {
    return {
      kind: "unavailable",
      reason: `desktop check failed: ${redactText(describeError(error), options.secrets)}`,
    };
  }
}
