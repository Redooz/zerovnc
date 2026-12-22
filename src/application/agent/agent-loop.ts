import { renderNotes } from "../knowledge/knowledge.ts";
import type { AgentPlanner } from "../ports/agent-planner.ts";
import type { Clock } from "../ports/clock.ts";
import type { KnowledgeNote } from "../ports/knowledge-repository.ts";
import type { ModelCallEvent } from "../ports/model-call-observer.ts";
import type { ToolSet } from "../tools/contract.ts";
import { DESKTOP_TOOLS_VERSION, MIN_ACTION_BUDGET_MS, observeNow, verifyNow, type DesktopToolDeps } from "../tools/desktop-tools.ts";
import {
  completionSummary,
  DEADLINE_SUMMARY,
  finishOutcome,
  MAX_CYCLES_SUMMARY,
  OBSERVE_FAILED_SUMMARY,
  PLANNER_FAILED_SUMMARY,
  stalledSummary,
  type LoopOutcome,
} from "./outcomes.ts";
import { renderState } from "./state-renderer.ts";
import { compactTranscript, DEFAULT_COMPACTION, type TranscriptEntry } from "./transcript.ts";

export {
  DEADLINE_SUMMARY,
  MAX_CYCLES_SUMMARY,
  NO_PLAN_SUMMARY,
  OBSERVE_FAILED_SUMMARY,
  PLANNER_FAILED_SUMMARY,
  type LoopOutcome,
} from "./outcomes.ts";
export { nextStepAfterVerification, renderState } from "./state-renderer.ts";

export const MAX_CYCLES = 25;
export const MAX_PLANNER_FAILURES = 2;
export const MAX_OBSERVE_FAILURES = 3;
export const MAX_IDLE_CYCLES = 2;

export interface AgentLoopInput {
  readonly instruction: string;
  readonly planner: AgentPlanner;
  readonly tools: ToolSet;
  readonly toolDeps: DesktopToolDeps;
  readonly clock: Clock;
  readonly signal: AbortSignal;
  readonly deadlineAt: Date;
  readonly trace: (kind: string, payload: Record<string, unknown>) => void;
  readonly onModelCall: (event: ModelCallEvent) => void;
  readonly secrets: readonly string[];
  readonly notes?: readonly KnowledgeNote[];
}

export async function runAgentLoop(input: AgentLoopInput): Promise<LoopOutcome> {
  const { state } = input.toolDeps;
  const remaining = (): number => input.deadlineAt.getTime() - input.clock.now().getTime();
  const finish = (status: "done" | "failed", summary: string): LoopOutcome => finishOutcome(status, summary, input.secrets);

  input.trace("tool_set", { tools: DESKTOP_TOOLS_VERSION, tool_names: input.tools.descriptors().map((d) => d.name) });
  let transcript: TranscriptEntry[] = [{ kind: "user", text: input.instruction, pinned: true }];
  let observeFailures = 0;
  let plannerFailures = 0;
  let idleCycles = 0;

  for (let cycle = 1; cycle <= MAX_CYCLES; cycle++) {
    if (input.signal.aborted) return { kind: "stopped" };
    if (remaining() < MIN_ACTION_BUDGET_MS) {
      input.trace("deadline_reached", { while: "active" });
      return finish("failed", DEADLINE_SUMMARY);
    }

    if (state.observation === null) {
      const observed = await observeForCycle(input, cycle);
      if (observed === "stopped") return { kind: "stopped" };
      if (observed === "failed") {
        observeFailures += 1;
        if (observeFailures >= MAX_OBSERVE_FAILURES) return finish("failed", OBSERVE_FAILED_SUMMARY);
        continue;
      }
      observeFailures = 0;
    }

    transcript = prepareCycleTranscript(input, cycle, transcript, remaining());
    const result = await executePlannerCycle(input, cycle, transcript, remaining);
    transcript.push(...result.appended);

    if (input.signal.aborted || result.stop === "aborted") return { kind: "stopped" };
    if (result.stop === "error") {
      plannerFailures += 1;
      if (plannerFailures >= MAX_PLANNER_FAILURES) return finish("failed", PLANNER_FAILED_SUMMARY);
      continue;
    }
    plannerFailures = 0;

    if (state.blocker !== null) {
      return finish("failed", `The task could not be completed: ${state.blocker}`);
    }
    if (state.verificationPassed()) {
      return finish("done", completionSummary(result.text, state));
    }

    const verified = await verifyAtTurnEnd(input, cycle, result.stop);
    if (verified === "stopped") return { kind: "stopped" };
    if (verified === "passed") return finish("done", completionSummary(result.text, state));

    idleCycles = result.stop === "end_of_turn" && result.toolCalls === 0 ? idleCycles + 1 : 0;
    if (idleCycles >= MAX_IDLE_CYCLES) {
      input.trace("stalled", { cycle, idle_cycles: idleCycles });
      return finish("failed", stalledSummary(state));
    }
  }
  return finish("failed", MAX_CYCLES_SUMMARY);
}

async function observeForCycle(input: AgentLoopInput, cycle: number): Promise<"ok" | "failed" | "stopped"> {
  const observed = await observeNow(input.toolDeps);
  if (input.signal.aborted) return "stopped";
  input.trace("observation_attempt", { cycle, status: observed.status, message: observed.message });
  return observed.status === "ok" ? "ok" : "failed";
}

function prepareCycleTranscript(
  input: AgentLoopInput,
  cycle: number,
  transcript: readonly TranscriptEntry[],
  remainingMs: number,
): TranscriptEntry[] {
  const { state } = input.toolDeps;
  const stateText = renderState(state, remainingMs, input.notes);
  const offered = renderNotes(input.notes ?? [], state.startScreenKey);
  if (offered !== null) input.trace("knowledge_offered", { cycle, notes: offered.count });
  const next = [...transcript, { kind: "user" as const, text: stateText }];
  const compacted = compactTranscript(next, DEFAULT_COMPACTION);
  if (compacted.report.shortened > 0 || compacted.report.omitted > 0) {
    input.trace("compaction", { ...compacted.report, cycle });
  }
  return [...compacted.entries];
}

async function executePlannerCycle(
  input: AgentLoopInput,
  cycle: number,
  transcript: readonly TranscriptEntry[],
  remainingMs: () => number,
) {
  input.tools.beginCycle();
  input.trace("planner_cycle", { cycle, phase: "start", entries: transcript.length });
  const result = await input.planner.runCycle({
    entries: transcript,
    tools: input.tools,
    signal: input.signal,
    remainingMs,
    onModelCall: input.onModelCall,
  });
  input.trace("planner_cycle", {
    cycle,
    phase: "end",
    stop: result.stop,
    tool_calls: result.toolCalls,
    prompt_version: result.promptVersion,
    failure: result.failure,
  });
  if (result.text !== "") input.trace("plan", { cycle, text: result.text });
  return result;
}

async function verifyAtTurnEnd(
  input: AgentLoopInput,
  cycle: number,
  stop: string,
): Promise<"skipped" | "stopped" | "passed" | "open"> {
  const { state } = input.toolDeps;
  if (stop !== "end_of_turn" || state.plan === null || state.verificationCurrent()) return "skipped";
  const verified = await verifyNow(input.toolDeps);
  if (input.signal.aborted) return "stopped";
  state.note({ tool: "verify_result (automatic)", status: verified.status, message: verified.message });
  input.trace("verification", {
    cycle,
    source: "loop",
    status: verified.status,
    results: state.verification?.results ?? [],
  });
  return state.verificationPassed() ? "passed" : "open";
}
