import type { TaskRunState } from "../tools/run-state.ts";
import { redactValue } from "../trace/redaction.ts";

export const OBSERVE_FAILED_SUMMARY = "Could not read the desktop screen; the task was not completed.";
export const PLANNER_FAILED_SUMMARY = "The planner did not respond properly; the task was not completed.";
export const DEADLINE_SUMMARY = "The task reached its time limit; desktop interaction was stopped.";
export const NO_PLAN_SUMMARY = "The planner finished without recording a verifiable plan; the task was not completed.";
export const MAX_CYCLES_SUMMARY = "The task did not finish within the allowed number of steps; the result was not confirmed.";

export type LoopOutcome =
  | { readonly kind: "finished"; readonly status: "done" | "failed"; readonly summary: string }
  | { readonly kind: "stopped" };

export function finishOutcome(status: "done" | "failed", summary: string, secrets: readonly string[]): LoopOutcome {
  return {
    kind: "finished",
    status,
    summary: redactValue(summary.trim(), secrets),
  };
}

export function stalledSummary(state: TaskRunState): string {
  if (state.plan === null) return NO_PLAN_SUMMARY;
  const open = state.unsupportedConditions().map((r) => `${r.condition} (${r.level})`);
  const detail = open.length > 0 ? open.join("; ") : "no complete verification ran";
  return `Could not confirm the result on screen; the task was not completed. Unconfirmed: ${detail}.`;
}

export function completionSummary(plannerText: string, state: TaskRunState): string {
  if (plannerText !== "") return plannerText;
  const conditions = state.plan?.completionConditions ?? [];
  return `Task completed. Verified conditions: ${conditions.join("; ")}.`;
}
