import { compareText } from "./metrics.ts";
import type { CalibrationDatasetConfig, LabelledTrial } from "./types.ts";

type SplitKey = CalibrationDatasetConfig["splitKey"];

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

function missingClassScore(fold: FoldState, group: TrialGroup): number {
  const needsPos = group.positives > 0 && fold.positives === 0 ? 1 : 0;
  const needsNeg = group.negatives > 0 && fold.negatives === 0 ? 1 : 0;
  return needsPos + needsNeg;
}

function pickBalancedFold(folds: readonly FoldState[], group: TrialGroup): FoldState {
  let best = folds[0]!;
  for (let i = 1; i < folds.length; i++) {
    const fold = folds[i]!;
    const foldNeed = missingClassScore(fold, group);
    const bestNeed = missingClassScore(best, group);
    if (foldNeed > bestNeed || (foldNeed === bestNeed && fold.trials.length < best.trials.length)) {
      best = fold;
    }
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
  const assignBucket = (bucket: readonly TrialGroup[]): void => {
    for (const group of sortGroupsLargestFirst(bucket)) {
      const target = pickBalancedFold(foldStates, group);
      target.trials.push(...group.trials);
      target.positives += group.positives;
      target.negatives += group.negatives;
    }
  };
  assignBucket(groups.filter((group) => group.positives > 0 && group.negatives === 0));
  assignBucket(groups.filter((group) => group.positives === 0 && group.negatives > 0));
  assignBucket(groups.filter((group) => group.positives > 0 && group.negatives > 0));
  const folds = foldStates.map((state) => state.trials);
  assertFoldsHaveBothClasses(folds, kFolds, splitKey);
  return folds;
}
