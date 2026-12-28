import type { Verdict } from "../graders/result.ts";
import type { SegmentReliabilitySummary, TaskReliabilitySummary } from "./reliability.ts";
import type { EvalMode, EvalReport, PreRegistrationHeader, TrialReport } from "./runner.ts";

export interface CalibrationProvenance {
  readonly axisName: string;
  readonly runId: string;
  readonly frozenVersionHash: string;
  readonly status: "passed" | "failed" | "halted_agreement" | "pending";
}

export const MECHANICAL_AXES = new Set([
  "status",
  "app_state",
  "answer",
  "reason_keys",
  "secrets",
  "execution",
]);

export interface SerializedAxisSummary {
  readonly axis: string;
  readonly pass: number;
  readonly fail: number;
  readonly not_evaluated: number;
  readonly passRate: number | null;
}

export interface ExtraAxisSpec {
  readonly name: string;
  readonly provenance?: CalibrationProvenance;
}

export interface SerializedEvalReport {
  readonly evalRunId: string;
  readonly generatedAt: string;
  readonly mode: EvalMode;
  readonly preRegistration: PreRegistrationHeader;
  readonly warnings: readonly string[];
  readonly counts: Record<Verdict, number>;
  readonly axes: readonly SerializedAxisSummary[];
  readonly tasks: readonly TaskReliabilitySummary[];
  readonly segments: readonly SegmentReliabilitySummary[];
  readonly trials: readonly TrialReport[];
}

export function validateSemanticAxisReporting(
  axisName: string,
  calibrationProvenance: CalibrationProvenance | undefined,
): void {
  if (axisName.trim().length === 0) {
    throw new Error("Axis name must be non-empty");
  }
  if (MECHANICAL_AXES.has(axisName)) return;
  if (calibrationProvenance === undefined) {
    throw new Error(
      `Cannot report pass^k for non-mechanical axis "${axisName}" without frozen CalibrationRun provenance`,
    );
  }
  if (calibrationProvenance.status !== "passed") {
    throw new Error(
      `Cannot report pass^k for non-mechanical axis "${axisName}": CalibrationRun status is "${calibrationProvenance.status}"`,
    );
  }
  if (calibrationProvenance.axisName !== axisName) {
    throw new Error(
      `CalibrationRun provenance axis "${calibrationProvenance.axisName}" does not match "${axisName}"`,
    );
  }
  if (
    calibrationProvenance.runId.trim().length === 0 ||
    calibrationProvenance.frozenVersionHash.trim().length === 0
  ) {
    throw new Error(
      `CalibrationRun provenance for axis "${axisName}" requires non-empty runId and frozenVersionHash`,
    );
  }
}

export function summarizeByAxis(trials: readonly TrialReport[]): SerializedAxisSummary[] {
  const countsByAxis = new Map<string, { pass: number; fail: number; not_evaluated: number }>();
  for (const trial of trials) {
    for (const check of trial.checks) {
      let bucket = countsByAxis.get(check.name);
      if (bucket === undefined) {
        bucket = { pass: 0, fail: 0, not_evaluated: 0 };
        countsByAxis.set(check.name, bucket);
      }
      bucket[check.outcome] += 1;
    }
  }
  return [...countsByAxis.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([axis, counts]) => {
      const evaluated = counts.pass + counts.fail;
      return {
        axis,
        pass: counts.pass,
        fail: counts.fail,
        not_evaluated: counts.not_evaluated,
        passRate: evaluated === 0 ? null : counts.pass / evaluated,
      };
    });
}

export function serializeEvalReport(
  report: EvalReport,
  options?: { readonly extraAxes?: readonly ExtraAxisSpec[] },
): SerializedEvalReport {
  const axes = summarizeByAxis(report.trials);
  if (report.preRegistration.emitsPassK) {
    const provenanceByAxis = new Map<string, CalibrationProvenance | undefined>();
    for (const extraAxis of options?.extraAxes ?? []) {
      validateSemanticAxisReporting(extraAxis.name, extraAxis.provenance);
      provenanceByAxis.set(extraAxis.name, extraAxis.provenance);
    }
    for (const summary of axes) {
      if (!MECHANICAL_AXES.has(summary.axis)) {
        validateSemanticAxisReporting(summary.axis, provenanceByAxis.get(summary.axis));
      }
    }
  }
  return {
    evalRunId: report.evalRunId,
    generatedAt: report.generatedAt,
    mode: report.mode,
    preRegistration: report.preRegistration,
    warnings: report.warnings,
    counts: report.counts,
    axes,
    tasks: report.tasks,
    segments: report.segments,
    trials: report.trials,
  };
}

export function formatEvalReportJson(
  report: EvalReport,
  options?: { readonly extraAxes?: readonly ExtraAxisSpec[] },
): string {
  return JSON.stringify(serializeEvalReport(report, options), null, 2);
}
