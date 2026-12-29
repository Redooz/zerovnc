import type { ConfusionCounts, LabelledTrial, PreRegisteredBars, SegmentMetrics } from "./types.ts";

export const DEFAULT_THRESHOLD = 0.5;

export function assertValidThreshold(threshold: number): void {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new Error(`Invalid threshold: ${String(threshold)} (must be finite in [0, 1])`);
  }
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function computeConfusion(
  trials: readonly LabelledTrial[],
  threshold: number,
  bars: Pick<PreRegisteredBars, "falsePositiveCost" | "falseNegativeCost">,
  minMargin?: number,
): ConfusionCounts {
  assertValidThreshold(threshold);
  if (minMargin !== undefined) assertValidThreshold(minMargin);
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;

  for (const trial of trials) {
    const passesMargin = minMargin === undefined || (trial.margin ?? 1) >= minMargin;
    const predicted = trial.probability >= threshold && passesMargin;
    if (predicted && trial.label) tp++;
    else if (predicted) fp++;
    else if (trial.label) fn++;
    else tn++;
  }

  return {
    tp,
    fp,
    tn,
    fn,
    precision: tp + fp === 0 ? null : tp / (tp + fp),
    recall: tp + fn === 0 ? null : tp / (tp + fn),
    errorCost: fp * bars.falsePositiveCost + fn * bars.falseNegativeCost,
  };
}

export function computeScaledErrorCost(
  counts: Pick<ConfusionCounts, "fp" | "fn">,
  bars: Pick<PreRegisteredBars, "falsePositiveCost" | "falseNegativeCost">,
): number {
  const scale = Math.max(bars.falsePositiveCost, bars.falseNegativeCost);
  return counts.fp * (bars.falsePositiveCost / scale) + counts.fn * (bars.falseNegativeCost / scale);
}

export function meetsPrecisionRecall(
  counts: ConfusionCounts,
  bars: Pick<PreRegisteredBars, "minPrecision" | "minRecall">,
): boolean {
  return (
    counts.precision !== null &&
    counts.precision >= bars.minPrecision &&
    counts.recall !== null &&
    counts.recall >= bars.minRecall
  );
}

export function computeSegmentMetrics(
  trials: readonly LabelledTrial[],
  threshold: number,
  bars: Pick<PreRegisteredBars, "falsePositiveCost" | "falseNegativeCost">,
  minMargin?: number,
): SegmentMetrics[] {
  const grouped = new Map<string, Map<string, LabelledTrial[]>>();

  for (const trial of trials) {
    if (trial.segment === undefined) continue;
    for (const [segmentKey, segmentValue] of Object.entries(trial.segment)) {
      let values = grouped.get(segmentKey);
      if (values === undefined) {
        values = new Map<string, LabelledTrial[]>();
        grouped.set(segmentKey, values);
      }
      let bucket = values.get(segmentValue);
      if (bucket === undefined) {
        bucket = [];
        values.set(segmentValue, bucket);
      }
      bucket.push(trial);
    }
  }

  const results: SegmentMetrics[] = [];
  for (const segmentKey of [...grouped.keys()].sort(compareText)) {
    const values = grouped.get(segmentKey)!;
    for (const segmentValue of [...values.keys()].sort(compareText)) {
      const bucket = values.get(segmentValue)!;
      results.push({
        segmentKey,
        segmentValue,
        trialCount: bucket.length,
        confusion: computeConfusion(bucket, threshold, bars, minMargin),
      });
    }
  }
  return results;
}
