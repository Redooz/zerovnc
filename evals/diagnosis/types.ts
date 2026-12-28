import type { TraceEvent, TraceEventKind } from "../../src/domain/execution/types.ts";
import type { Segment } from "../fixtures/schema.ts";
import type { CheckResult, Verdict } from "../graders/result.ts";
import type { ClassifiedPollError } from "../runner/poll-errors.ts";
import type { EvalMode } from "../runner/types.ts";

export const GULF_TAGS = ["comprehension", "specification", "generalization"] as const;

export type GulfTag = (typeof GULF_TAGS)[number];

export const VALID_GULF_TAGS: ReadonlySet<GulfTag> = new Set(GULF_TAGS);

export interface TraceBundle {
  readonly evalRunId: string;
  readonly fixtureId: string;
  readonly trialIndex: number;
  readonly mode: EvalMode;
  readonly taskId: string | null;
  readonly verdict: Verdict;
  readonly segment: Segment;
  readonly expectedStatus: string;
  readonly actualStatus: string;
  readonly elapsedMs: number;
  readonly timedOut: boolean;
  readonly checks: readonly CheckResult[];
  readonly summary: string;
  readonly pollErrors: readonly ClassifiedPollError[];
  readonly resetError?: string;
  readonly configVersions?: Readonly<Record<string, string>>;
  readonly eventCount: number;
  readonly eventKindCounts: Readonly<Partial<Record<TraceEventKind, number>>>;
  readonly traceDurationMs: number;
  readonly traces: readonly TraceEvent[];
}

export interface FailureModeExemplar {
  readonly traceId: string;
  readonly taskId?: string;
  readonly traceUrl?: string;
}

export interface FailureModeSummary {
  readonly id: string;
  readonly name: string;
  readonly gulf: GulfTag;
  readonly count: number;
  readonly rate: number;
  readonly segmentCounts: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly exemplars: readonly FailureModeExemplar[];
  readonly linkedEvaluator: "none";
}

export interface SaturationPoint {
  readonly traceIndex: number;
  readonly traceId: string;
  readonly newModes: readonly string[];
  readonly cumulativeModes: number;
  readonly consecutiveZeroNew: number;
}

export interface SaturationMilestone {
  readonly target: number;
  readonly reached: boolean;
  readonly remaining: number;
}

export interface SaturationReport {
  readonly uniqueTraceCount: number;
  readonly codedTraceCount: number;
  readonly milestones: readonly SaturationMilestone[];
  readonly curve: readonly SaturationPoint[];
  readonly consecutiveZeroNewAtEnd: number;
  readonly saturated: boolean;
}

export interface OpenCodeSummary {
  readonly code: string;
  readonly count: number;
  readonly traceIds: readonly string[];
}

export interface LabelConflict {
  readonly traceId: string;
  readonly annotatorIds: readonly string[];
  readonly failureModes: readonly string[];
}

export interface TaxonomyReport {
  readonly source: string;
  readonly pulledAt: string;
  readonly uniqueTraceCount: number;
  readonly totalLabelCount: number;
  readonly openCodes: readonly OpenCodeSummary[];
  readonly failureModes: readonly FailureModeSummary[];
  readonly conflicts: readonly LabelConflict[];
  readonly saturation: SaturationReport;
}

export type LeverType = "prompt" | "architecture" | "model" | "fine_tune";

export const VALID_LEVER_TYPES: ReadonlySet<LeverType> = new Set([
  "prompt",
  "architecture",
  "model",
  "fine_tune",
]);

export interface VersionChange {
  readonly before: string;
  readonly after: string;
}

export interface SingleLeverSpec {
  readonly leverType: LeverType;
  readonly leverDescription: string;
  readonly changedVersions: Readonly<Record<string, VersionChange>>;
}

export interface AxisDelta {
  readonly axis: string;
  readonly passRateBefore: number | null;
  readonly passRateAfter: number | null;
  readonly delta: number | null;
  readonly passCountDelta: number;
  readonly failCountDelta: number;
  readonly notEvaluatedCountDelta: number;
}

export interface SegmentDelta {
  readonly key: string;
  readonly segmentKey: string;
  readonly value: string;
  readonly fractionMeetingTargetBefore: number | null;
  readonly fractionMeetingTargetAfter: number | null;
  readonly fractionMeetingTargetDelta: number | null;
  readonly medianPass1Before: number | null;
  readonly medianPass1After: number | null;
  readonly medianPass1Delta: number | null;
  readonly medianPassKBefore: number | null;
  readonly medianPassKAfter: number | null;
  readonly medianPassKDelta: number | null;
  readonly newlyFailingTasks: readonly string[];
  readonly newlyFlakyTasks: readonly string[];
  readonly recoveredTasks: readonly string[];
}

export interface FailureModeDelta {
  readonly id: string;
  readonly name: string;
  readonly gulf: GulfTag;
  readonly countBefore: number;
  readonly countAfter: number;
  readonly countDelta: number;
  readonly rateBefore: number;
  readonly rateAfter: number;
  readonly rateDelta: number;
}

export interface SingleLeverComparisonReport {
  readonly baselineRunId: string;
  readonly afterRunId: string;
  readonly mode: EvalMode;
  readonly lever: SingleLeverSpec;
  readonly axisDeltas: readonly AxisDelta[];
  readonly segmentDeltas: readonly SegmentDelta[];
  readonly failureModeDeltas?: readonly FailureModeDelta[];
}
