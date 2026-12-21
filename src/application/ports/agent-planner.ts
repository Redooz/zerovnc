import type { TranscriptEntry } from "../agent/transcript.ts";
import type { ToolSet } from "../tools/contract.ts";
import type { ModelCallEvent } from "./model-call-observer.ts";

export interface PlanCycleInput {
  readonly entries: readonly TranscriptEntry[];
  readonly tools: ToolSet;
  readonly signal: AbortSignal;
  readonly remainingMs: () => number;
  readonly onModelCall: (event: ModelCallEvent) => void;
}

export type CycleStop = "action_taken" | "end_of_turn" | "aborted" | "error";

export interface PlanCycleResult {
  readonly appended: readonly TranscriptEntry[];
  readonly text: string;
  readonly stop: CycleStop;
  readonly failure: string | null;
  readonly promptVersion: string;
  readonly toolCalls: number;
}

export interface AgentPlanner {
  runCycle(input: PlanCycleInput): Promise<PlanCycleResult>;
}
