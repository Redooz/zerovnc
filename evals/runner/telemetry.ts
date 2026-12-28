import type { TraceEvent } from "../../src/domain/execution/types.ts";
import type { EvalTelemetryBundle } from "../ports.ts";
import { redactText, redactValue } from "../redaction.ts";
import { describeError } from "./poll-errors.ts";
import type { TrialReport } from "./report-types.ts";
import type { EvalOptions, RunPlan } from "./types.ts";

export async function emitTrialTelemetry(
  report: TrialReport,
  rawTaskId: string | null,
  options: EvalOptions,
  plan: RunPlan,
  warnings: string[],
): Promise<void> {
  if (options.telemetrySink === undefined) return;
  const rawTraces = await readTrialTraces(rawTaskId, report, options, warnings);
  const bundle = buildTelemetryBundle(report, rawTraces, options.secrets, plan);
  try {
    await options.telemetrySink.recordTrial(bundle);
  } catch (error) {
    warnings.push(
      `telemetry write failed for ${report.fixtureId}#${report.trialIndex}: ${redactText(describeError(error), options.secrets)}`,
    );
  }
}

async function readTrialTraces(
  rawTaskId: string | null,
  report: TrialReport,
  options: EvalOptions,
  warnings: string[],
): Promise<readonly TraceEvent[]> {
  if (rawTaskId === null || options.traceSource === undefined) return [];
  try {
    return await options.traceSource.readByTaskId(rawTaskId);
  } catch (error) {
    warnings.push(
      `trace read failed for ${report.fixtureId}#${report.trialIndex}: ${redactText(describeError(error), options.secrets)}`,
    );
    return [];
  }
}

function buildTelemetryBundle(
  report: TrialReport,
  rawTraces: readonly TraceEvent[],
  secrets: readonly string[],
  plan: RunPlan,
): EvalTelemetryBundle {
  return {
    evalRunId: plan.evalRunId,
    fixtureId: report.fixtureId,
    trialIndex: report.trialIndex,
    mode: plan.mode,
    taskId: report.taskId,
    verdict: report.verdict,
    segment: report.segment,
    checks: report.checks.map((check) => ({
      name: check.name,
      outcome: check.outcome,
      detail: redactText(check.detail, secrets),
    })),
    traces: redactValue(rawTraces, secrets),
    metadata: redactValue(
      {
        expectedStatus: report.expectedStatus,
        actualStatus: report.actualStatus,
        elapsedMs: report.elapsedMs,
        timedOut: report.timedOut,
        pollErrors: report.pollErrors,
        ...(report.resetError === undefined ? {} : { resetError: report.resetError }),
        ...(plan.preRegistration.configVersions === undefined
          ? {}
          : { configVersions: plan.preRegistration.configVersions }),
      },
      secrets,
    ),
  };
}
