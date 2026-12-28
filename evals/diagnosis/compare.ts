import type { Segment } from "../fixtures/schema.ts";
import type { SegmentReliabilitySummary, TaskQualityTag, TaskReliabilitySummary } from "../runner/reliability.ts";
import type { SerializedAxisSummary, SerializedEvalReport } from "../runner/report.ts";
import { ownValue } from "./object-utils.ts";
import {
  VALID_LEVER_TYPES,
  type AxisDelta,
  type FailureModeDelta,
  type FailureModeSummary,
  type SegmentDelta,
  type SingleLeverComparisonReport,
  type SingleLeverSpec,
  type TaxonomyReport,
} from "./types.ts";

export interface CompareSingleLeverInput {
  readonly baseline: SerializedEvalReport;
  readonly after: SerializedEvalReport;
  readonly lever: SingleLeverSpec;
  readonly baselineTaxonomy?: TaxonomyReport;
  readonly afterTaxonomy?: TaxonomyReport;
}

function deltaOrNull(before: number | null, after: number | null): number | null {
  return before === null || after === null ? null : after - before;
}

function validateLeverSpec(lever: SingleLeverSpec): void {
  if (!VALID_LEVER_TYPES.has(lever.leverType)) {
    throw new Error(`Invalid leverType "${String(lever.leverType)}"`);
  }
  if (lever.leverDescription.trim().length === 0) {
    throw new Error("leverDescription must be non-empty");
  }
  const entries = Object.entries(lever.changedVersions);
  if (entries.length === 0) {
    throw new Error("changedVersions must declare at least one changed version");
  }
  for (const [key, change] of entries) {
    if (key.trim().length === 0) throw new Error("changedVersions keys must be non-empty");
    if (change.before.trim().length === 0 || change.after.trim().length === 0) {
      throw new Error(`changedVersions["${key}"] must have non-empty before and after values`);
    }
    if (change.before === change.after) {
      throw new Error(`changedVersions["${key}"] must differ (before === after === "${change.before}")`);
    }
  }
}

function formatVersion(value: string | undefined): string {
  return value === undefined ? "missing" : `"${value}"`;
}

function validateConfigDrift(
  baseline: SerializedEvalReport,
  after: SerializedEvalReport,
  lever: SingleLeverSpec,
): void {
  const beforeVersions = baseline.preRegistration.configVersions ?? {};
  const afterVersions = after.preRegistration.configVersions ?? {};
  const allKeys = new Set([
    ...Object.keys(beforeVersions),
    ...Object.keys(afterVersions),
    ...Object.keys(lever.changedVersions),
  ]);
  const undeclared: string[] = [];

  for (const key of [...allKeys].sort()) {
    const beforeVal = ownValue(beforeVersions, key);
    const afterVal = ownValue(afterVersions, key);
    const declared = ownValue(lever.changedVersions, key);
    if (declared === undefined) {
      if (beforeVal !== afterVal) undeclared.push(key);
      continue;
    }
    if (beforeVal !== declared.before) {
      throw new Error(
        `Declared changedVersions["${key}"].before ("${declared.before}") contradicts baseline configVersions (${formatVersion(beforeVal)})`,
      );
    }
    if (afterVal !== declared.after) {
      throw new Error(
        `Declared changedVersions["${key}"].after ("${declared.after}") contradicts after configVersions (${formatVersion(afterVal)})`,
      );
    }
  }
  if (undeclared.length > 0) {
    throw new Error(`Undeclared configVersions drift detected for key(s): ${undeclared.join(", ")}`);
  }
}

function countDelta(before: number | undefined, after: number | undefined): number {
  return (after ?? 0) - (before ?? 0);
}

function buildAxisDelta(
  axis: string,
  before: SerializedAxisSummary | undefined,
  after: SerializedAxisSummary | undefined,
): AxisDelta {
  const passRateBefore = before?.passRate ?? null;
  const passRateAfter = after?.passRate ?? null;
  return {
    axis,
    passRateBefore,
    passRateAfter,
    delta: deltaOrNull(passRateBefore, passRateAfter),
    passCountDelta: countDelta(before?.pass, after?.pass),
    failCountDelta: countDelta(before?.fail, after?.fail),
    notEvaluatedCountDelta: countDelta(before?.not_evaluated, after?.not_evaluated),
  };
}

function computeAxisDeltas(
  baselineAxes: readonly SerializedAxisSummary[],
  afterAxes: readonly SerializedAxisSummary[],
): AxisDelta[] {
  const beforeMap = new Map(baselineAxes.map((axis) => [axis.axis, axis]));
  const afterMap = new Map(afterAxes.map((axis) => [axis.axis, axis]));
  const allNames = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();

  return allNames.map((axis) => buildAxisDelta(axis, beforeMap.get(axis), afterMap.get(axis)));
}

type TaskTransition = "newlyFailing" | "newlyFlaky" | "recovered" | "none";

const RECOVERABLE_TAGS = new Set<TaskQualityTag>(["hard_or_broken", "high_variance", "below_target"]);

function classifyTaskTransition(beforeTag: TaskQualityTag, afterTag: TaskQualityTag): TaskTransition {
  if (afterTag === "hard_or_broken" && beforeTag !== "hard_or_broken") return "newlyFailing";
  if (afterTag === "high_variance" && beforeTag !== "high_variance" && beforeTag !== "hard_or_broken") {
    return "newlyFlaky";
  }
  if (afterTag === "reliable" && RECOVERABLE_TAGS.has(beforeTag)) return "recovered";
  return "none";
}

function computeTaskTransitions(
  segmentKey: keyof Segment,
  value: string,
  beforeTasks: readonly TaskReliabilitySummary[],
  afterTasks: readonly TaskReliabilitySummary[],
): {
  readonly newlyFailingTasks: string[];
  readonly newlyFlakyTasks: string[];
  readonly recoveredTasks: string[];
} {
  const beforeTags = new Map<string, TaskQualityTag>();
  for (const task of beforeTasks) {
    if (task.segment[segmentKey] === value) beforeTags.set(task.fixtureId, task.qualityTag);
  }
  const newlyFailingTasks: string[] = [];
  const newlyFlakyTasks: string[] = [];
  const recoveredTasks: string[] = [];

  for (const task of afterTasks) {
    if (task.segment[segmentKey] !== value) continue;
    const beforeTag = beforeTags.get(task.fixtureId);
    if (beforeTag === undefined || beforeTag === "insufficient_trials") continue;
    const transition = classifyTaskTransition(beforeTag, task.qualityTag);
    if (transition === "newlyFailing") newlyFailingTasks.push(task.fixtureId);
    else if (transition === "newlyFlaky") newlyFlakyTasks.push(task.fixtureId);
    else if (transition === "recovered") recoveredTasks.push(task.fixtureId);
  }
  return {
    newlyFailingTasks: newlyFailingTasks.sort(),
    newlyFlakyTasks: newlyFlakyTasks.sort(),
    recoveredTasks: recoveredTasks.sort(),
  };
}

function segmentEntryKey(segment: SegmentReliabilitySummary): string {
  return `${segment.segmentKey}:${segment.value}`;
}

function metricPair(
  before: number | null,
  after: number | null,
): { readonly before: number | null; readonly after: number | null; readonly delta: number | null } {
  return { before, after, delta: deltaOrNull(before, after) };
}

function medianOrNull(dist: SegmentReliabilitySummary["pass1Distribution"] | undefined): number | null {
  return dist?.median ?? null;
}

function buildSegmentDelta(
  key: string,
  before: SegmentReliabilitySummary | undefined,
  afterSeg: SegmentReliabilitySummary | undefined,
  baseline: SerializedEvalReport,
  after: SerializedEvalReport,
  bothEmitPassK: boolean,
): SegmentDelta {
  const ref = (afterSeg ?? before) as SegmentReliabilitySummary;
  const frac = metricPair(before?.fractionMeetingTarget ?? null, afterSeg?.fractionMeetingTarget ?? null);
  const med1 = metricPair(medianOrNull(before?.pass1Distribution), medianOrNull(afterSeg?.pass1Distribution));
  const medK = bothEmitPassK
    ? metricPair(medianOrNull(before?.passKDistribution), medianOrNull(afterSeg?.passKDistribution))
    : metricPair(null, null);
  const transitions = computeTaskTransitions(ref.segmentKey, ref.value, baseline.tasks, after.tasks);

  return {
    key,
    segmentKey: ref.segmentKey,
    value: ref.value,
    fractionMeetingTargetBefore: frac.before,
    fractionMeetingTargetAfter: frac.after,
    fractionMeetingTargetDelta: frac.delta,
    medianPass1Before: med1.before,
    medianPass1After: med1.after,
    medianPass1Delta: med1.delta,
    medianPassKBefore: medK.before,
    medianPassKAfter: medK.after,
    medianPassKDelta: medK.delta,
    ...transitions,
  };
}

function computeSegmentDeltas(
  baseline: SerializedEvalReport,
  after: SerializedEvalReport,
): SegmentDelta[] {
  const beforeMap = new Map(baseline.segments.map((seg) => [segmentEntryKey(seg), seg]));
  const afterMap = new Map(after.segments.map((seg) => [segmentEntryKey(seg), seg]));
  const allKeys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
  const bothEmitPassK = baseline.preRegistration.emitsPassK && after.preRegistration.emitsPassK;

  return allKeys.map((key) =>
    buildSegmentDelta(key, beforeMap.get(key), afterMap.get(key), baseline, after, bothEmitPassK),
  );
}

function computeFailureModeDeltas(
  baselineTaxonomy: TaxonomyReport,
  afterTaxonomy: TaxonomyReport,
): FailureModeDelta[] {
  const beforeMap = new Map(baselineTaxonomy.failureModes.map((mode) => [mode.id, mode]));
  const afterMap = new Map(afterTaxonomy.failureModes.map((mode) => [mode.id, mode]));
  const allIds = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();

  return allIds.map((id) => {
    const before = beforeMap.get(id);
    const after = afterMap.get(id);
    if (before !== undefined && after !== undefined && before.gulf !== after.gulf) {
      throw new Error(
        `Conflicting gulf tags for failure mode "${id}" across taxonomies: "${before.gulf}" vs "${after.gulf}"`,
      );
    }
    const ref = (after ?? before) as FailureModeSummary;
    const countBefore = before?.count ?? 0;
    const countAfter = after?.count ?? 0;
    const rateBefore = before?.rate ?? 0;
    const rateAfter = after?.rate ?? 0;
    return {
      id,
      name: ref.name,
      gulf: ref.gulf,
      countBefore,
      countAfter,
      countDelta: countAfter - countBefore,
      rateBefore,
      rateAfter,
      rateDelta: rateAfter - rateBefore,
    };
  });
}

export function compareSingleLever(input: CompareSingleLeverInput): SingleLeverComparisonReport {
  validateLeverSpec(input.lever);
  if (input.baseline.mode !== input.after.mode) {
    throw new Error(
      `Cannot compare reports with different modes: "${input.baseline.mode}" vs "${input.after.mode}"`,
    );
  }
  validateConfigDrift(input.baseline, input.after, input.lever);
  if ((input.baselineTaxonomy === undefined) !== (input.afterTaxonomy === undefined)) {
    throw new Error("baselineTaxonomy and afterTaxonomy must either both be provided or both be omitted");
  }
  const failureModeDeltas =
    input.baselineTaxonomy !== undefined && input.afterTaxonomy !== undefined
      ? computeFailureModeDeltas(input.baselineTaxonomy, input.afterTaxonomy)
      : undefined;

  return {
    baselineRunId: input.baseline.evalRunId,
    afterRunId: input.after.evalRunId,
    mode: input.baseline.mode,
    lever: input.lever,
    axisDeltas: computeAxisDeltas(input.baseline.axes, input.after.axes),
    segmentDeltas: computeSegmentDeltas(input.baseline, input.after),
    ...(failureModeDeltas === undefined ? {} : { failureModeDeltas }),
  };
}
