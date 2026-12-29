import { assertHoldoutAllowed, loadFrozen, recordHoldoutRun } from "../freeze/freeze-store.ts";
import { computeConfusion, DEFAULT_THRESHOLD, meetsPrecisionRecall } from "./metrics.ts";
import type {
  CalibrationRunConfig,
  ConfusionCounts,
  HoldoutAdoption,
  HoldoutReport,
  LabelledTrial,
  PreRegisteredBars,
} from "./types.ts";

export interface HoldoutGuardContext {
  readonly configHash: string;
  readonly frozenConfigPath?: string;
  readonly expectedConfigHash?: string;
  readonly datasetHash?: string;
  readonly splitManifestHash?: string;
}

export interface HoldoutEvaluationOptions extends HoldoutGuardContext {
  readonly markerPath: string;
  readonly candidateMinMargin?: number | null;
  readonly recordedAt?: string;
}

function resolveFrozenGraderModel(models: Readonly<Record<string, string>>): string | undefined {
  return Object.hasOwn(models, "grader") ? models.grader : undefined;
}

function collectVersionMismatches(
  config: CalibrationRunConfig,
  frozen: ReturnType<typeof loadFrozen>,
): string[] {
  const mismatches: string[] = [];
  if (frozen.rubricVersion !== config.frozenVersions.rubricVersion) {
    mismatches.push(`rubricVersion (${frozen.rubricVersion} != ${config.frozenVersions.rubricVersion})`);
  }
  if (frozen.extractionVersion !== config.frozenVersions.extractionVersion) {
    mismatches.push(
      `extractionVersion (${frozen.extractionVersion} != ${config.frozenVersions.extractionVersion})`,
    );
  }
  if (frozen.scoreMatrixVersion !== config.frozenVersions.scoreMatrixVersion) {
    mismatches.push(
      `scoreMatrixVersion (${frozen.scoreMatrixVersion} != ${config.frozenVersions.scoreMatrixVersion})`,
    );
  }
  const frozenGrader = resolveFrozenGraderModel(frozen.models);
  if (frozenGrader !== config.frozenVersions.graderModel) {
    mismatches.push(`models.grader (${frozenGrader ?? "missing"} != ${config.frozenVersions.graderModel})`);
  }
  return mismatches;
}

function assertFrozenConfigMatches(config: CalibrationRunConfig, context: HoldoutGuardContext): void {
  if (context.frozenConfigPath === undefined) return;
  const frozen = loadFrozen(context.frozenConfigPath);
  const mismatches = collectVersionMismatches(config, frozen);
  if (context.datasetHash === undefined || frozen.datasetHash !== context.datasetHash) {
    mismatches.push(`datasetHash (${frozen.datasetHash} != ${context.datasetHash ?? "missing"})`);
  }
  if (context.splitManifestHash === undefined || frozen.splitManifestHash !== context.splitManifestHash) {
    mismatches.push(`splitManifestHash (${frozen.splitManifestHash} != ${context.splitManifestHash ?? "missing"})`);
  }
  if (mismatches.length > 0) {
    throw new Error(`Frozen config mismatch before holdout: ${mismatches.join(", ")}`);
  }
}

export function assertHoldoutConfigValid(config: CalibrationRunConfig, context: HoldoutGuardContext): void {
  if (context.expectedConfigHash !== undefined && context.expectedConfigHash !== context.configHash) {
    throw new Error(
      `Holdout config hash mismatch: expected ${context.expectedConfigHash}, got ${context.configHash}`,
    );
  }
  assertFrozenConfigMatches(config, context);
}

function computeCostNormalizedImprovement(
  defaultMetrics: ConfusionCounts,
  tunedMetrics: ConfusionCounts,
  bars: Pick<PreRegisteredBars, "falsePositiveCost" | "falseNegativeCost">,
): number {
  const positives = defaultMetrics.tp + defaultMetrics.fn;
  const negatives = defaultMetrics.fp + defaultMetrics.tn;
  if (positives === 0 && negatives === 0) return 0;
  const scale =
    positives > 0 && negatives > 0
      ? Math.max(bars.falsePositiveCost, bars.falseNegativeCost)
      : positives > 0
        ? bars.falseNegativeCost
        : bars.falsePositiveCost;
  const fpUnit = negatives > 0 ? bars.falsePositiveCost / scale : 0;
  const fnUnit = positives > 0 ? bars.falseNegativeCost / scale : 0;
  const totalPossibleCost = positives * fnUnit + negatives * fpUnit;
  const savedCost =
    (defaultMetrics.fp - tunedMetrics.fp) * fpUnit + (defaultMetrics.fn - tunedMetrics.fn) * fnUnit;
  return savedCost / totalPossibleCost;
}

function selectHoldoutDecision(
  defaultMetrics: ConfusionCounts,
  tunedMetrics: ConfusionCounts | null,
  candidateThreshold: number | null,
  bars: PreRegisteredBars,
): {
  improvement: number;
  adopted: HoldoutAdoption;
  adoptedThreshold: number;
  meetsMinimums: boolean;
} {
  if (candidateThreshold === null || tunedMetrics === null) {
    return {
      improvement: 0,
      adopted: "default_0.50",
      adoptedThreshold: DEFAULT_THRESHOLD,
      meetsMinimums: meetsPrecisionRecall(defaultMetrics, bars),
    };
  }
  const improvement = computeCostNormalizedImprovement(defaultMetrics, tunedMetrics, bars);
  const tunedAdopted = meetsPrecisionRecall(tunedMetrics, bars) && improvement >= bars.mde;
  return {
    improvement,
    adopted: tunedAdopted ? "tuned" : "default_0.50",
    adoptedThreshold: tunedAdopted ? candidateThreshold : DEFAULT_THRESHOLD,
    meetsMinimums: meetsPrecisionRecall(tunedAdopted ? tunedMetrics : defaultMetrics, bars),
  };
}

export function evaluateHoldoutOnce(
  config: CalibrationRunConfig,
  heldOut: readonly LabelledTrial[],
  candidateThreshold: number | null,
  options: HoldoutEvaluationOptions,
): HoldoutReport {
  assertHoldoutConfigValid(config, options);
  assertHoldoutAllowed(options.markerPath);

  const bars = config.preRegisteredBars;
  const defaultMetrics = computeConfusion(heldOut, DEFAULT_THRESHOLD, bars);
  const minMargin = options.candidateMinMargin ?? undefined;
  const tunedMetrics =
    candidateThreshold === null ? null : computeConfusion(heldOut, candidateThreshold, bars, minMargin);
  const decision = selectHoldoutDecision(defaultMetrics, tunedMetrics, candidateThreshold, bars);
  if (!Number.isFinite(decision.improvement)) {
    throw new Error(`Holdout improvement is not finite: ${String(decision.improvement)}`);
  }

  recordHoldoutRun(options.markerPath, {
    configHash: options.configHash,
    recordedAt: options.recordedAt ?? new Date().toISOString(),
    runId: config.runId,
  });

  const report: HoldoutReport = {
    defaultThreshold: DEFAULT_THRESHOLD,
    candidateThreshold,
    defaultMetrics,
    tunedMetrics,
    improvement: decision.improvement,
    meetsMinimums: decision.meetsMinimums,
    adopted: decision.adopted,
    adoptedThreshold: decision.adoptedThreshold,
    markerPath: options.markerPath,
    configHash: options.configHash,
  };
  if (options.candidateMinMargin === undefined) return report;
  return {
    ...report,
    candidateMinMargin: options.candidateMinMargin,
    adoptedMinMargin: decision.adopted === "tuned" ? options.candidateMinMargin : null,
  };
}
