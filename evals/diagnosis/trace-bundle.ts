import type { TraceEvent, TraceEventKind } from "../../src/domain/execution/types.ts";
import type { TraceSource } from "../ports.ts";
import { redactText, redactValue } from "../redaction.ts";
import type { CheckResult } from "../graders/result.ts";
import type { ClassifiedPollError } from "../runner/poll-errors.ts";
import type { TrialReport } from "../runner/report-types.ts";
import type { EvalMode } from "../runner/types.ts";
import { defineOwnDataProperty } from "./object-utils.ts";
import type { TraceBundle } from "./types.ts";

export interface BuildTraceBundleInput {
  readonly evalRunId: string;
  readonly report: TrialReport;
  readonly mode: EvalMode;
  readonly traces: readonly TraceEvent[];
  readonly configVersions?: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
}

export interface CollectTraceBundleInput {
  readonly traceSource: TraceSource;
  readonly report: TrialReport;
  readonly evalRunId: string;
  readonly mode: EvalMode;
  readonly rawTaskId: string | null;
  readonly configVersions?: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
}

function summarizeTraceEvents(traces: readonly TraceEvent[]): {
  readonly eventKindCounts: Readonly<Partial<Record<TraceEventKind, number>>>;
  readonly traceDurationMs: number;
} {
  const counts = new Map<TraceEventKind, number>();
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  let validCount = 0;

  for (const event of traces) {
    counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1);
    const ms = event.at instanceof Date ? event.at.getTime() : Number.NaN;
    if (Number.isFinite(ms)) {
      validCount += 1;
      if (ms < minMs) minMs = ms;
      if (ms > maxMs) maxMs = ms;
    }
  }

  const eventKindCounts: Partial<Record<TraceEventKind, number>> = {};
  for (const [kind, count] of [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    defineOwnDataProperty(eventKindCounts, kind, count);
  }

  const traceDurationMs = validCount >= 2 ? maxMs - minMs : 0;
  return { eventKindCounts, traceDurationMs };
}

function redactCheck(check: CheckResult, secrets: readonly string[]): CheckResult {
  return {
    name: redactText(check.name, secrets),
    outcome: check.outcome,
    detail: redactText(check.detail, secrets),
    ...(check.falseSuccess === undefined ? {} : { falseSuccess: check.falseSuccess }),
  };
}

function redactPollError(error: ClassifiedPollError, secrets: readonly string[]): ClassifiedPollError {
  return {
    disposition: error.disposition,
    kind: error.kind,
    ...(error.status === undefined ? {} : { status: error.status }),
    message: redactText(error.message, secrets),
  };
}

export function buildTraceBundle(input: BuildTraceBundleInput): TraceBundle {
  const { evalRunId, report, mode, traces, configVersions, secrets } = input;
  const redactedTraces = redactValue(traces, secrets);
  const { eventKindCounts, traceDurationMs } = summarizeTraceEvents(redactedTraces);

  return {
    evalRunId: redactText(evalRunId, secrets),
    fixtureId: redactText(report.fixtureId, secrets),
    trialIndex: report.trialIndex,
    mode,
    taskId: report.taskId === null ? null : redactText(report.taskId, secrets),
    verdict: report.verdict,
    segment: redactValue(report.segment, secrets),
    expectedStatus: redactText(report.expectedStatus, secrets),
    actualStatus: redactText(report.actualStatus, secrets),
    elapsedMs: report.elapsedMs,
    timedOut: report.timedOut,
    checks: report.checks.map((check) => redactCheck(check, secrets)),
    summary: redactText(report.summary, secrets),
    pollErrors: report.pollErrors.map((err) => redactPollError(err, secrets)),
    ...(report.resetError === undefined ? {} : { resetError: redactText(report.resetError, secrets) }),
    ...(configVersions === undefined ? {} : { configVersions: redactValue(configVersions, secrets) }),
    eventCount: redactedTraces.length,
    eventKindCounts,
    traceDurationMs,
    traces: redactedTraces,
  };
}

export async function collectTraceBundle(input: CollectTraceBundleInput): Promise<TraceBundle> {
  const traces =
    input.rawTaskId === null ? [] : await input.traceSource.readByTaskId(input.rawTaskId);
  return buildTraceBundle({
    evalRunId: input.evalRunId,
    report: input.report,
    mode: input.mode,
    traces,
    ...(input.configVersions === undefined ? {} : { configVersions: input.configVersions }),
    secrets: input.secrets,
  });
}
