import {
  assertValidThreshold,
  compareText,
  computeConfusion,
  DEFAULT_THRESHOLD,
  meetsPrecisionRecall,
} from "./metrics.ts";
import type {
  CalibrationDatasetConfig,
  CalibrationRunConfig,
  ConfusionCounts,
  FoldResult,
  KFoldReport,
  LabelledTrial,
} from "./types.ts";

export const DEFAULT_CANDIDATE_THRESHOLDS: readonly number[] = [
  0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95,
];

type SplitKey = CalibrationDatasetConfig["splitKey"];

interface TrialGroup {
  readonly key: string;
  readonly trials: readonly LabelledTrial[];
  readonly posRate: number;
}

interface SelectedCandidate {
  readonly threshold: number;
  readonly minMargin?: number;
  readonly metrics: ConfusionCounts;
}

function groupTrials(trials: readonly LabelledTrial[], splitKey: SplitKey): TrialGroup[] {
  const byKey = new Map<string, LabelledTrial[]>();
  for (const trial of trials) {
    const key = trial[splitKey];
    let bucket = byKey.get(key);
    if (bucket === undefined) {
      bucket = [];
      byKey.set(key, bucket);
    }
    bucket.push(trial);
  }
  const groups: TrialGroup[] = [];
  for (const key of [...byKey.keys()].sort(compareText)) {
    const bucket = byKey.get(key)!.sort((a, b) => compareText(a.id, b.id));
    const positives = bucket.filter((trial) => trial.label).length;
    groups.push({ key, trials: bucket, posRate: positives / bucket.length });
  }
  return groups.sort((a, b) => b.posRate - a.posRate || compareText(a.key, b.key));
}

function assertFoldsHaveBothClasses(folds: readonly LabelledTrial[][], kFolds: number, splitKey: SplitKey): void {
  for (let i = 0; i < folds.length; i++) {
    const bucket = folds[i]!;
    const positives = bucket.filter((trial) => trial.label).length;
    const negatives = bucket.length - positives;
    if (positives === 0 || negatives === 0) {
      throw new Error(
        `Cannot build ${kFolds} group-stratified folds by ${splitKey}: fold ${i} has ${positives} positives and ${negatives} negatives`,
      );
    }
  }
}

export function buildStratifiedFolds(
  trials: readonly LabelledTrial[],
  kFolds: number,
  splitKey: SplitKey = "sessionId",
): LabelledTrial[][] {
  const groups = groupTrials(trials, splitKey);
  if (groups.length < kFolds) {
    throw new Error(
      `Cannot build ${kFolds} group-stratified folds with ${groups.length} ${splitKey} groups`,
    );
  }
  const folds: LabelledTrial[][] = Array.from({ length: kFolds }, () => []);
  groups.forEach((group, index) => {
    folds[index % kFolds]!.push(...group.trials);
  });
  assertFoldsHaveBothClasses(folds, kFolds, splitKey);
  return folds;
}

function normalizeCandidates(candidates: readonly number[], label: string): number[] {
  if (candidates.length === 0) {
    throw new Error(`At least one candidate ${label} is required`);
  }
  const unique = new Set<number>();
  for (const candidate of candidates) {
    assertValidThreshold(candidate);
    unique.add(candidate);
  }
  return [...unique].sort((a, b) => a - b);
}

function isBetterCandidate(
  threshold: number,
  minMargin: number | undefined,
  metrics: ConfusionCounts,
  best: SelectedCandidate | null,
): boolean {
  if (best === null) return true;
  if (metrics.errorCost !== best.metrics.errorCost) return metrics.errorCost < best.metrics.errorCost;
  const candidateDistance = Math.abs(threshold - DEFAULT_THRESHOLD);
  const bestDistance = Math.abs(best.threshold - DEFAULT_THRESHOLD);
  if (candidateDistance !== bestDistance) return candidateDistance < bestDistance;
  if (threshold !== best.threshold) return threshold < best.threshold;
  return (minMargin ?? 0) < (best.minMargin ?? 0);
}

function selectFoldCandidate(
  train: readonly LabelledTrial[],
  thresholds: readonly number[],
  margins: readonly number[] | undefined,
  config: CalibrationRunConfig,
): SelectedCandidate | null {
  const bars = config.preRegisteredBars;
  const marginList: readonly (number | undefined)[] = margins ?? [undefined];
  let best: SelectedCandidate | null = null;

  for (const threshold of thresholds) {
    for (const minMargin of marginList) {
      const metrics = computeConfusion(train, threshold, bars, minMargin);
      if (!meetsPrecisionRecall(metrics, bars)) continue;
      if (isBetterCandidate(threshold, minMargin, metrics, best)) {
        best = minMargin === undefined ? { threshold, metrics } : { threshold, minMargin, metrics };
      }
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

function buildFoldResult(
  foldIndex: number,
  train: readonly LabelledTrial[],
  validation: readonly LabelledTrial[],
  best: SelectedCandidate | null,
  tuneMargin: boolean,
  config: CalibrationRunConfig,
): FoldResult {
  if (best === null) {
    const base: FoldResult = {
      fold: foldIndex,
      trainCount: train.length,
      validationCount: validation.length,
      feasible: false,
      selectedThreshold: null,
      trainMetrics: null,
      validationMetrics: null,
    };
    return tuneMargin ? { ...base, selectedMinMargin: null } : base;
  }
  const base: FoldResult = {
    fold: foldIndex,
    trainCount: train.length,
    validationCount: validation.length,
    feasible: true,
    selectedThreshold: best.threshold,
    trainMetrics: best.metrics,
    validationMetrics: computeConfusion(validation, best.threshold, config.preRegisteredBars, best.minMargin),
  };
  return tuneMargin ? { ...base, selectedMinMargin: best.minMargin ?? null } : base;
}

export function runStratifiedKFold(
  config: CalibrationRunConfig,
  calibrationTrials: readonly LabelledTrial[],
  candidates: readonly number[] = DEFAULT_CANDIDATE_THRESHOLDS,
  marginCandidates?: readonly number[],
): KFoldReport {
  const normalizedThresholds = normalizeCandidates(candidates, "threshold");
  const normalizedMargins =
    marginCandidates === undefined ? undefined : normalizeCandidates(marginCandidates, "margin threshold");
  const tuneMargin = normalizedMargins !== undefined;
  const partitioned = buildStratifiedFolds(calibrationTrials, config.dataset.kFolds, config.dataset.splitKey);
  const folds: FoldResult[] = [];
  const feasibleThresholds: number[] = [];
  const feasibleMargins: number[] = [];

  for (let foldIndex = 0; foldIndex < partitioned.length; foldIndex++) {
    const validation = partitioned[foldIndex]!;
    const train = partitioned.flatMap((bucket, index) => (index === foldIndex ? [] : bucket));
    const best = selectFoldCandidate(train, normalizedThresholds, normalizedMargins, config);
    if (best !== null) {
      feasibleThresholds.push(best.threshold);
      if (best.minMargin !== undefined) feasibleMargins.push(best.minMargin);
    }
    folds.push(buildFoldResult(foldIndex, train, validation, best, tuneMargin, config));
  }

  const report: KFoldReport = {
    kFolds: config.dataset.kFolds,
    candidateThresholds: normalizedThresholds,
    folds,
    feasibleFoldCount: feasibleThresholds.length,
    infeasibleFoldCount: config.dataset.kFolds - feasibleThresholds.length,
    selectedThreshold: computeMedian(feasibleThresholds),
  };
  if (!tuneMargin) return report;
  return {
    ...report,
    candidateMarginThresholds: normalizedMargins,
    selectedMinMargin: computeMedian(feasibleMargins),
  };
}
