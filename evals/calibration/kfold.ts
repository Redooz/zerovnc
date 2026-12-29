import {
  assertValidThreshold,
  compareText,
  computeConfusion,
  computeScaledErrorCost,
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
  PreRegisteredBars,
} from "./types.ts";

export const DEFAULT_CANDIDATE_THRESHOLDS: readonly number[] = [
  0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95,
];

type SplitKey = CalibrationDatasetConfig["splitKey"];
type CostBars = Pick<PreRegisteredBars, "falsePositiveCost" | "falseNegativeCost">;

interface TrialGroup {
  readonly key: string;
  readonly trials: readonly LabelledTrial[];
  readonly positives: number;
  readonly negatives: number;
  readonly posRate: number;
}

interface FoldState {
  readonly trials: LabelledTrial[];
  positives: number;
  negatives: number;
}

interface SelectedCandidate {
  readonly threshold: number;
  readonly minMargin?: number;
  readonly metrics: ConfusionCounts;
}

interface ThresholdMarginPair {
  readonly threshold: number;
  readonly minMargin: number;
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
    groups.push({
      key,
      trials: bucket,
      positives,
      negatives: bucket.length - positives,
      posRate: positives / bucket.length,
    });
  }
  return groups;
}

function sortGroupsLargestFirst(groups: readonly TrialGroup[]): TrialGroup[] {
  return [...groups].sort(
    (a, b) => b.trials.length - a.trials.length || b.posRate - a.posRate || compareText(a.key, b.key),
  );
}

function pickBalancedFold(folds: readonly FoldState[], targetClass: "positives" | "negatives"): FoldState {
  let best = folds[0]!;
  for (let i = 1; i < folds.length; i++) {
    const fold = folds[i]!;
    const foldMissing = fold[targetClass] === 0;
    const bestMissing = best[targetClass] === 0;
    if (foldMissing !== bestMissing) {
      if (foldMissing) best = fold;
      continue;
    }
    if (fold.trials.length < best.trials.length) best = fold;
  }
  return best;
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
  if (!Number.isInteger(kFolds) || kFolds < 1) {
    throw new Error(`Invalid kFolds: ${String(kFolds)} (must be a positive integer)`);
  }
  const groups = groupTrials(trials, splitKey);
  if (groups.length < kFolds) {
    throw new Error(
      `Cannot build ${kFolds} group-stratified folds with ${groups.length} ${splitKey} groups`,
    );
  }
  const foldStates: FoldState[] = Array.from({ length: kFolds }, () => ({ trials: [], positives: 0, negatives: 0 }));
  const assignBucket = (bucket: readonly TrialGroup[], targetClass: "positives" | "negatives"): void => {
    for (const group of sortGroupsLargestFirst(bucket)) {
      const target = pickBalancedFold(foldStates, targetClass);
      target.trials.push(...group.trials);
      target.positives += group.positives;
      target.negatives += group.negatives;
    }
  };
  assignBucket(groups.filter((group) => group.positives > 0), "positives");
  assignBucket(groups.filter((group) => group.positives === 0), "negatives");
  const folds = foldStates.map((state) => state.trials);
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

function isPreferredTie(
  threshold: number,
  minMargin: number | undefined,
  bestThreshold: number,
  bestMinMargin: number | undefined,
): boolean {
  const candidateDistance = Math.abs(threshold - DEFAULT_THRESHOLD);
  const bestDistance = Math.abs(bestThreshold - DEFAULT_THRESHOLD);
  if (candidateDistance !== bestDistance) return candidateDistance < bestDistance;
  if (threshold !== bestThreshold) return threshold < bestThreshold;
  return (minMargin ?? 0) < (bestMinMargin ?? 0);
}

function isBetterCandidate(candidate: SelectedCandidate, best: SelectedCandidate | null, bars: CostBars): boolean {
  if (best === null) return true;
  const candidateCost = computeScaledErrorCost(candidate.metrics, bars);
  const bestCost = computeScaledErrorCost(best.metrics, bars);
  if (candidateCost !== bestCost) return candidateCost < bestCost;
  return isPreferredTie(candidate.threshold, candidate.minMargin, best.threshold, best.minMargin);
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
      const candidate: SelectedCandidate =
        minMargin === undefined ? { threshold, metrics } : { threshold, minMargin, metrics };
      if (isBetterCandidate(candidate, best, bars)) best = candidate;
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

function selectClosestPairToMedians(
  pairs: readonly ThresholdMarginPair[],
  medianThreshold: number,
  medianMargin: number,
): ThresholdMarginPair {
  let best = pairs[0]!;
  let bestDistance = Math.abs(best.threshold - medianThreshold) + Math.abs(best.minMargin - medianMargin);
  for (let i = 1; i < pairs.length; i++) {
    const pair = pairs[i]!;
    const distance = Math.abs(pair.threshold - medianThreshold) + Math.abs(pair.minMargin - medianMargin);
    if (
      distance < bestDistance ||
      (distance === bestDistance && isPreferredTie(pair.threshold, pair.minMargin, best.threshold, best.minMargin))
    ) {
      best = pair;
      bestDistance = distance;
    }
  }
  return best;
}

function selectJointPair(
  pairs: readonly ThresholdMarginPair[],
  calibrationTrials: readonly LabelledTrial[],
  config: CalibrationRunConfig,
): { selectedThreshold: number | null; selectedMinMargin: number | null } {
  if (pairs.length === 0) return { selectedThreshold: null, selectedMinMargin: null };
  const bars = config.preRegisteredBars;
  const uniquePairs = [...new Map(pairs.map((pair) => [`${pair.threshold}:${pair.minMargin}`, pair])).values()];
  let best: SelectedCandidate | null = null;

  for (const pair of uniquePairs) {
    const metrics = computeConfusion(calibrationTrials, pair.threshold, bars, pair.minMargin);
    if (!meetsPrecisionRecall(metrics, bars)) continue;
    const candidate: SelectedCandidate = { threshold: pair.threshold, minMargin: pair.minMargin, metrics };
    if (isBetterCandidate(candidate, best, bars)) best = candidate;
  }
  if (best !== null) {
    return { selectedThreshold: best.threshold, selectedMinMargin: best.minMargin ?? null };
  }
  const medianThreshold = computeMedian(pairs.map((pair) => pair.threshold))!;
  const medianMargin = computeMedian(pairs.map((pair) => pair.minMargin))!;
  const fallback = selectClosestPairToMedians(uniquePairs, medianThreshold, medianMargin);
  return { selectedThreshold: fallback.threshold, selectedMinMargin: fallback.minMargin };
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
  const feasiblePairs: ThresholdMarginPair[] = [];

  for (let foldIndex = 0; foldIndex < partitioned.length; foldIndex++) {
    const validation = partitioned[foldIndex]!;
    const train = partitioned.flatMap((bucket, index) => (index === foldIndex ? [] : bucket));
    const best = selectFoldCandidate(train, normalizedThresholds, normalizedMargins, config);
    if (best !== null) {
      feasibleThresholds.push(best.threshold);
      if (best.minMargin !== undefined) feasiblePairs.push({ threshold: best.threshold, minMargin: best.minMargin });
    }
    folds.push(buildFoldResult(foldIndex, train, validation, best, tuneMargin, config));
  }

  const baseReport: KFoldReport = {
    kFolds: config.dataset.kFolds,
    candidateThresholds: normalizedThresholds,
    folds,
    feasibleFoldCount: feasibleThresholds.length,
    infeasibleFoldCount: config.dataset.kFolds - feasibleThresholds.length,
    selectedThreshold: computeMedian(feasibleThresholds),
  };
  if (!tuneMargin) return baseReport;
  const joint = selectJointPair(feasiblePairs, calibrationTrials, config);
  return {
    ...baseReport,
    candidateMarginThresholds: normalizedMargins,
    selectedThreshold: joint.selectedThreshold,
    selectedMinMargin: joint.selectedMinMargin,
  };
}
