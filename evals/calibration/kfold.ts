import { assertValidThreshold, computeConfusion, DEFAULT_THRESHOLD, meetsPrecisionRecall } from "./metrics.ts";
import type { CalibrationRunConfig, ConfusionCounts, FoldResult, KFoldReport, LabelledTrial } from "./types.ts";

export const DEFAULT_CANDIDATE_THRESHOLDS: readonly number[] = [
  0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95,
];

function compareTrialIds(a: LabelledTrial, b: LabelledTrial): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function buildStratifiedFolds(trials: readonly LabelledTrial[], kFolds: number): LabelledTrial[][] {
  const positives = trials.filter((trial) => trial.label).sort(compareTrialIds);
  const negatives = trials.filter((trial) => !trial.label).sort(compareTrialIds);

  if (positives.length < kFolds || negatives.length < kFolds) {
    throw new Error(
      `Cannot build ${kFolds} stratified folds with ${positives.length} positives and ${negatives.length} negatives`,
    );
  }

  const folds: LabelledTrial[][] = Array.from({ length: kFolds }, () => []);
  positives.forEach((trial, index) => folds[index % kFolds]!.push(trial));
  negatives.forEach((trial, index) => folds[index % kFolds]!.push(trial));
  return folds;
}

function normalizeCandidates(candidates: readonly number[]): number[] {
  if (candidates.length === 0) {
    throw new Error("At least one candidate threshold is required");
  }
  const unique = new Set<number>();
  for (const candidate of candidates) {
    assertValidThreshold(candidate);
    unique.add(candidate);
  }
  return [...unique].sort((a, b) => a - b);
}

function isBetterCandidate(
  candidate: number,
  metrics: ConfusionCounts,
  best: { threshold: number; metrics: ConfusionCounts } | null,
): boolean {
  if (best === null) return true;
  if (metrics.errorCost !== best.metrics.errorCost) return metrics.errorCost < best.metrics.errorCost;
  const candidateDistance = Math.abs(candidate - DEFAULT_THRESHOLD);
  const bestDistance = Math.abs(best.threshold - DEFAULT_THRESHOLD);
  if (candidateDistance !== bestDistance) return candidateDistance < bestDistance;
  return candidate < best.threshold;
}

function selectFoldThreshold(
  train: readonly LabelledTrial[],
  candidates: readonly number[],
  config: CalibrationRunConfig,
): { threshold: number; metrics: ConfusionCounts } | null {
  const bars = config.preRegisteredBars;
  let best: { threshold: number; metrics: ConfusionCounts } | null = null;

  for (const candidate of candidates) {
    const metrics = computeConfusion(train, candidate, bars);
    if (!meetsPrecisionRecall(metrics, bars)) continue;
    if (isBetterCandidate(candidate, metrics, best)) {
      best = { threshold: candidate, metrics };
    }
  }
  return best;
}

function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function runStratifiedKFold(
  config: CalibrationRunConfig,
  calibrationTrials: readonly LabelledTrial[],
  candidates: readonly number[] = DEFAULT_CANDIDATE_THRESHOLDS,
): KFoldReport {
  const normalizedCandidates = normalizeCandidates(candidates);
  const partitioned = buildStratifiedFolds(calibrationTrials, config.dataset.kFolds);
  const folds: FoldResult[] = [];
  const feasibleThresholds: number[] = [];

  for (let foldIndex = 0; foldIndex < partitioned.length; foldIndex++) {
    const validation = partitioned[foldIndex]!;
    const train = partitioned.flatMap((bucket, index) => (index === foldIndex ? [] : bucket));
    const best = selectFoldThreshold(train, normalizedCandidates, config);
    if (best === null) {
      folds.push({
        fold: foldIndex,
        trainCount: train.length,
        validationCount: validation.length,
        feasible: false,
        selectedThreshold: null,
        trainMetrics: null,
        validationMetrics: null,
      });
      continue;
    }
    feasibleThresholds.push(best.threshold);
    folds.push({
      fold: foldIndex,
      trainCount: train.length,
      validationCount: validation.length,
      feasible: true,
      selectedThreshold: best.threshold,
      trainMetrics: best.metrics,
      validationMetrics: computeConfusion(validation, best.threshold, config.preRegisteredBars),
    });
  }

  return {
    kFolds: config.dataset.kFolds,
    candidateThresholds: normalizedCandidates,
    folds,
    feasibleFoldCount: feasibleThresholds.length,
    infeasibleFoldCount: config.dataset.kFolds - feasibleThresholds.length,
    selectedThreshold: computeMedian(feasibleThresholds),
  };
}
