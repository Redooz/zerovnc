import type { LoadedFixture, Segment } from "../fixtures/schema.ts";
import type { AppStateEvidence } from "../graders/app-state.ts";
import { gradeExecution } from "../graders/execution.ts";
import {
  gradeRun,
  type AgentOutcome,
  type ExecutionEvidence,
  type GradedRun,
} from "../graders/index.ts";
import type { CheckResult } from "../graders/result.ts";
import { redactText } from "../redaction.ts";
import type { ClassifiedPollError } from "./poll-errors.ts";
import type { PollResult } from "./polling.ts";
import type { TrialReport } from "./report-types.ts";

export interface GradedTrialInput {
  readonly loaded: LoadedFixture;
  readonly trialIndex: number;
  readonly segment: Segment;
  readonly taskId: string | null;
  readonly outcome: AgentOutcome;
  readonly evidence: AppStateEvidence;
  readonly execution: ExecutionEvidence;
  readonly pollErrors: readonly ClassifiedPollError[];
  readonly secrets: readonly string[];
}

export interface PolledTrialInput {
  readonly loaded: LoadedFixture;
  readonly trialIndex: number;
  readonly segment: Segment;
  readonly taskId: string;
  readonly polled: PollResult;
  readonly evidence: AppStateEvidence;
  readonly deadlineMs: number;
  readonly secrets: readonly string[];
}

const NOT_RUN_RESET_DETAIL = "not run: desktop reset failed";
const NOT_RUN_AXES = ["status", "app_state", "answer", "reason_keys", "secrets"] as const;

export function buildResetFailedTrialReport(
  loaded: LoadedFixture,
  trialIndex: number,
  segment: Segment,
  execution: ExecutionEvidence,
  secrets: readonly string[],
): TrialReport {
  const checks: CheckResult[] = [
    ...NOT_RUN_AXES.map((name): CheckResult => ({
      name,
      outcome: "not_evaluated",
      detail: NOT_RUN_RESET_DETAIL,
    })),
    gradeExecution(execution, secrets),
  ];
  return {
    fixtureId: loaded.fixture.id,
    trialIndex,
    segment,
    file: loaded.file,
    taskId: null,
    expectedStatus: loaded.fixture.expected_status,
    actualStatus: "not_run",
    elapsedMs: execution.elapsedMs,
    timedOut: false,
    verdict: "not_evaluated",
    checks,
    summary: "",
    pollErrors: [],
    ...(execution.resetError === undefined ? {} : { resetError: execution.resetError }),
  };
}

export function buildPolledTrialReport(input: PolledTrialInput): TrialReport {
  const { polled } = input;
  const transientCount = polled.pollErrors.filter((entry) => entry.disposition === "transient").length;
  const execution: ExecutionEvidence = {
    deadlineMs: input.deadlineMs,
    elapsedMs: polled.elapsedMs,
    timedOut: polled.timedOut,
    transientPollErrorCount: transientCount,
    ...(polled.permanentPollError === undefined
      ? {}
      : {
          permanentPollError: {
            kind: polled.permanentPollError.kind,
            message: polled.permanentPollError.message,
            ...(polled.permanentPollError.status === undefined
              ? {}
              : { status: polled.permanentPollError.status }),
          },
        }),
  };
  return buildGradedTrialReport({
    loaded: input.loaded,
    trialIndex: input.trialIndex,
    segment: input.segment,
    taskId: input.taskId,
    outcome: polled.outcome ?? { status: "timed_out", summary: "" },
    evidence: input.evidence,
    execution,
    pollErrors: polled.pollErrors,
    secrets: input.secrets,
  });
}

export function buildGradedTrialReport(input: GradedTrialInput): TrialReport {
  const graded: GradedRun = gradeRun(
    input.loaded.fixture,
    input.outcome,
    input.evidence,
    input.secrets,
    input.execution,
  );
  return {
    fixtureId: input.loaded.fixture.id,
    trialIndex: input.trialIndex,
    segment: input.segment,
    file: input.loaded.file,
    taskId: input.taskId === null ? null : redactText(input.taskId, input.secrets),
    expectedStatus: input.loaded.fixture.expected_status,
    actualStatus: redactText(input.outcome.status, input.secrets),
    elapsedMs: input.execution.elapsedMs,
    timedOut: input.execution.timedOut,
    verdict: graded.verdict,
    checks: graded.checks.map((check) => ({
      ...check,
      detail: redactText(check.detail, input.secrets),
    })),
    summary: redactText(input.outcome.summary, input.secrets),
    pollErrors: input.pollErrors,
  };
}
