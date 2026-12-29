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

export interface HoldoutEvaluationOptions {
  readonly configHash: string;
  readonly markerPath?: string;
  readonly frozenConfigPath?: string;
  readonly expectedConfigHash?: string;
  readonly recordedAt?: string;
}

function assertFrozenConfigMatches(config: CalibrationRunConfig, frozenConfigPath: string): void {
  const frozen = loadFrozen(frozenConfigPath);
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
  if (mismatches.length > 0) {
    throw new Error(`Frozen config mismatch before holdout: ${mismatches.join(", ")}`);
  }
}

function computeCostNormalizedImprovement(
  defaultMetrics: ConfusionCounts,
  tunedMetrics: ConfusionCounts,
  bars: Pick<PreRegisteredBars, "falsePositiveCost" | "falseNegativeCost">,
): number {
  const positives = defaultMetrics.tp + defaultMetrics.fn;
  const negatives = defaultMetrics.fp + defaultMetrics.tn;
  const totalPossibleCost = positives * bars.falseNegativeCost + negatives * bars.falsePositiveCost;
  if (totalPossibleCost === 0) return 0;
  return (defaultMetrics.errorCost - tunedMetrics.errorCost) / totalPossibleCost;
}

function assertHoldoutGuards(config: CalibrationRunConfig, options: HoldoutEvaluationOptions): void {
  if (options.expectedConfigHash !== undefined && options.expectedConfigHash !== options.configHash) {
    throw new Error(
      `Holdout config hash mismatch: expected ${options.expectedConfigHash}, got ${options.configHash}`,
    );
  }
  if (options.frozenConfigPath !== undefined) {
    assertFrozenConfigMatches(config, options.frozenConfigPath);
  }
  if (options.markerPath !== undefined) {
    assertHoldoutAllowed(options.markerPath);
  }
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
  assertHoldoutGuards(config, options);

  const bars = config.preRegisteredBars;
  const defaultMetrics = computeConfusion(heldOut, DEFAULT_THRESHOLD, bars);
  const tunedMetrics = candidateThreshold === null ? null : computeConfusion(heldOut, candidateThreshold, bars);
  const decision = selectHoldoutDecision(defaultMetrics, tunedMetrics, candidateThreshold, bars);

  if (options.markerPath !== undefined) {
    recordHoldoutRun(options.markerPath, {
      configHash: options.configHash,
      recordedAt: options.recordedAt ?? new Date().toISOString(),
      runId: config.runId,
    });
  }

  return {
    defaultThreshold: DEFAULT_THRESHOLD,
    candidateThreshold,
    defaultMetrics,
    tunedMetrics,
    improvement: decision.improvement,
    meetsMinimums: decision.meetsMinimums,
    adopted: decision.adopted,
    adoptedThreshold: decision.adoptedThreshold,
    markerPath: options.markerPath ?? null,
    configHash: options.configHash,
  };
}
