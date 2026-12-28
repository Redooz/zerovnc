import type { TraceEvent } from "../src/domain/execution/types.ts";
import type { AgentSubmission, Segment } from "./fixtures/schema.ts";
import type { AppStateEvidence } from "./graders/app-state.ts";
import type { AgentOutcome } from "./graders/index.ts";
import type { CheckOutcome } from "./graders/result.ts";

export interface RequestBudget {
  readonly timeoutMs: number;
}

export interface AgentHealth {
  readonly ok: boolean;
  readonly learningEnabled?: boolean;
}

export interface AgentClient {
  submit(submission: AgentSubmission, budget?: RequestBudget): Promise<string>;
  poll(taskId: string, budget?: RequestBudget): Promise<AgentOutcome>;
  health?(budget?: RequestBudget): Promise<AgentHealth>;
}

export interface DesktopResetOptions {
  readonly locale?: "es_ES" | "en_US";
  readonly app?: string;
}

export interface DesktopControl {
  reset(options?: DesktopResetOptions): Promise<void>;
  check(practice: unknown): Promise<AppStateEvidence>;
}

export interface TraceSource {
  readByTaskId(taskId: string): Promise<readonly TraceEvent[]>;
}

export interface EvalCheckOutcome {
  readonly name: string;
  readonly outcome: CheckOutcome;
  readonly detail?: string;
}

export interface EvalTelemetryBundle {
  readonly evalRunId: string;
  readonly fixtureId: string;
  readonly trialIndex: number;
  readonly mode: "reliability" | "smoke" | "learning";
  readonly taskId: string | null;
  readonly verdict: "pass" | "fail" | "not_evaluated";
  readonly segment: Segment;
  readonly checks: readonly EvalCheckOutcome[];
  readonly traces: readonly TraceEvent[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface EvalTelemetrySink {
  recordTrial(bundle: EvalTelemetryBundle): Promise<void>;
}

export interface HumanLabelRecord {
  readonly id: string;
  readonly traceId: string;
  readonly taskId?: string;
  readonly annotatorId: string;
  readonly openCode?: string;
  readonly failureMode?: string;
  readonly gulf?: "comprehension" | "specification" | "generalization";
  readonly label?: string | number | boolean;
  readonly createdAt: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LabelSnapshot {
  readonly source: string;
  readonly pulledAt: string;
  readonly labels: readonly HumanLabelRecord[];
}

export interface LabelSource {
  fetchLabels(options?: { readonly dataset?: string; readonly since?: string }): Promise<LabelSnapshot>;
}
