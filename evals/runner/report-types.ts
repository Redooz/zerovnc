import type { Segment } from "../fixtures/schema.ts";
import type { CheckResult, Verdict } from "../graders/result.ts";
import type { ClassifiedPollError } from "./poll-errors.ts";
import type { SegmentReliabilitySummary, TaskReliabilitySummary } from "./reliability.ts";
import type { EvalMode, TrialOrder } from "./types.ts";

export interface PreRegistrationHeader {
  readonly mode: EvalMode;
  readonly modeLabel: string;
  readonly emitsPassK: boolean;
  readonly k: number;
  readonly n: number;
  readonly targetPassK: number;
  readonly nJustification?: string;
  readonly trialOrder: TrialOrder;
  readonly startedAt: string;
  readonly configVersions?: Readonly<Record<string, string>>;
}

export interface TrialReport {
  readonly fixtureId: string;
  readonly trialIndex: number;
  readonly segment: Segment;
  readonly file: string;
  readonly taskId: string | null;
  readonly expectedStatus: string;
  readonly actualStatus: string;
  readonly elapsedMs: number;
  readonly timedOut: boolean;
  readonly verdict: Verdict;
  readonly checks: readonly CheckResult[];
  readonly summary: string;
  readonly pollErrors: readonly ClassifiedPollError[];
  readonly resetError?: string;
}

export interface EvalReport {
  readonly evalRunId: string;
  readonly generatedAt: string;
  readonly mode: EvalMode;
  readonly preRegistration: PreRegistrationHeader;
  readonly warnings: readonly string[];
  readonly counts: Record<Verdict, number>;
  readonly trials: readonly TrialReport[];
  readonly tasks: readonly TaskReliabilitySummary[];
  readonly segments: readonly SegmentReliabilitySummary[];
}
