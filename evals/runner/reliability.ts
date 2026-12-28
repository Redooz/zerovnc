import type { Segment } from "../fixtures/schema.ts";
import type { Verdict } from "../graders/result.ts";

export interface ReliabilityProfile {
  readonly k: number;
  readonly n: number;
  readonly targetPassK: number;
  readonly nJustification?: string;
}

export type TaskQualityTag =
  | "hard_or_broken"
  | "high_variance"
  | "reliable"
  | "below_target"
  | "insufficient_trials";

export const HIGH_VARIANCE_PASS1_FLOOR = 0.6;

export interface TaskReliabilitySummary {
  readonly fixtureId: string;
  readonly segment: Segment;
  readonly nTotal: number;
  readonly nEvaluated: number;
  readonly nPasses: number;
  readonly nFails: number;
  readonly nNotEvaluated: number;
  readonly pass1: number | null;
  readonly passK: number | null;
  readonly insufficientValidTrials: boolean;
  readonly qualityTag: TaskQualityTag;
}

export interface NumericDistribution {
  readonly min: number;
  readonly median: number;
  readonly max: number;
}

export interface SegmentReliabilitySummary {
  readonly segmentKey: keyof Segment;
  readonly value: string;
  readonly taskCount: number;
  readonly evaluatedTaskCount: number;
  readonly meetingTargetCount: number;
  readonly fractionMeetingTarget: number | null;
  readonly pass1Distribution: NumericDistribution | null;
  readonly passKDistribution: NumericDistribution | null;
  readonly failingTasks: readonly string[];
  readonly flakyTasks: readonly string[];
}

export interface TaskReliabilityInput {
  readonly fixtureId: string;
  readonly segment: Segment;
  readonly verdicts: readonly Verdict[];
  readonly profile: ReliabilityProfile;
  readonly emitPassK: boolean;
}

const SEGMENT_KEYS: readonly (keyof Segment)[] = ["app", "locale", "level", "split", "task_type"];

export function combinations(n: number, k: number): number {
  if (!Number.isInteger(n) || !Number.isInteger(k) || n < 0 || k < 0 || k > n) return 0;
  const m = Math.min(k, n - k);
  let result = 1n;
  const bigN = BigInt(n);
  const bigM = BigInt(m);
  for (let i = 1n; i <= bigM; i += 1n) {
    result = (result * (bigN - bigM + i)) / i;
  }
  return Number(result);
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function gcd(a: bigint, b: bigint): bigint {
  let x = a;
  let y = b;
  while (y !== 0n) {
    const r = x % y;
    x = y;
    y = r;
  }
  return x;
}

function computePassK(nPasses: number, nEvaluated: number, k: number): number {
  if (nPasses < k) return 0;
  if (nPasses === nEvaluated) return 1;
  let num = 1n;
  let den = 1n;
  for (let i = 0; i < k; i += 1) {
    num *= BigInt(nPasses - i);
    den *= BigInt(nEvaluated - i);
  }
  const divisor = gcd(num, den);
  num /= divisor;
  den /= divisor;
  if (den <= MAX_SAFE) return Number(num) / Number(den);
  const shift = den.toString(2).length - num.toString(2).length + 64;
  const scaled = (num << BigInt(shift)) / den;
  return Number(scaled) * Math.pow(2, -shift);
}

export function computeTaskReliability(input: TaskReliabilityInput): TaskReliabilitySummary {
  let nPasses = 0;
  let nFails = 0;
  let nNotEvaluated = 0;
  for (const verdict of input.verdicts) {
    if (verdict === "pass") nPasses += 1;
    else if (verdict === "fail") nFails += 1;
    else nNotEvaluated += 1;
  }
  const nTotal = input.verdicts.length;
  const nEvaluated = nPasses + nFails;
  const pass1 = nEvaluated === 0 ? null : nPasses / nEvaluated;
  const insufficientValidTrials = nEvaluated < input.profile.k;
  const passK =
    !input.emitPassK || insufficientValidTrials
      ? null
      : computePassK(nPasses, nEvaluated, input.profile.k);

  return {
    fixtureId: input.fixtureId,
    segment: input.segment,
    nTotal,
    nEvaluated,
    nPasses,
    nFails,
    nNotEvaluated,
    pass1,
    passK,
    insufficientValidTrials,
    qualityTag: classifyQualityTag(pass1, passK, input.profile.targetPassK),
  };
}

function classifyQualityTag(
  pass1: number | null,
  passK: number | null,
  targetPassK: number,
): TaskQualityTag {
  if (passK === null) return "insufficient_trials";
  if (pass1 === 0) return "hard_or_broken";
  if (passK >= targetPassK) return "reliable";
  if (pass1 !== null && pass1 >= HIGH_VARIANCE_PASS1_FLOOR) return "high_variance";
  return "below_target";
}

export function computeDistribution(values: readonly number[]): NumericDistribution | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const min = sorted[0] as number;
  const max = sorted[sorted.length - 1] as number;
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? (sorted[mid] as number)
      : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  return { min, median, max };
}

export function computeSegmentSummaries(
  taskSummaries: readonly TaskReliabilitySummary[],
): SegmentReliabilitySummary[] {
  const summaries: SegmentReliabilitySummary[] = [];
  for (const segmentKey of SEGMENT_KEYS) {
    const groups = new Map<string, TaskReliabilitySummary[]>();
    for (const summary of taskSummaries) {
      const value = summary.segment[segmentKey];
      const bucket = groups.get(value);
      if (bucket) bucket.push(summary);
      else groups.set(value, [summary]);
    }
    const sortedValues = [...groups.keys()].sort();
    for (const value of sortedValues) {
      const group = groups.get(value) as TaskReliabilitySummary[];
      const pass1Values = group.flatMap((task) => (task.pass1 === null ? [] : [task.pass1]));
      const passKValues = group.flatMap((task) => (task.passK === null ? [] : [task.passK]));
      const evaluatedTaskCount = passKValues.length;
      const meetingTargetCount = group.filter((task) => task.qualityTag === "reliable").length;
      summaries.push({
        segmentKey,
        value,
        taskCount: group.length,
        evaluatedTaskCount,
        meetingTargetCount,
        fractionMeetingTarget: evaluatedTaskCount === 0 ? null : meetingTargetCount / evaluatedTaskCount,
        pass1Distribution: computeDistribution(pass1Values),
        passKDistribution: computeDistribution(passKValues),
        failingTasks: group.filter((task) => task.qualityTag === "hard_or_broken").map((task) => task.fixtureId),
        flakyTasks: group.filter((task) => task.qualityTag === "high_variance").map((task) => task.fixtureId),
      });
    }
  }
  return summaries;
}
