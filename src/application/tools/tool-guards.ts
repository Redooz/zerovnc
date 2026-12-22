import type { Observation, ObservedElement } from "../../domain/perception/observation.ts";
import type { TaskId } from "../../domain/tasks/task.ts";
import type { ActionResult, DesktopExecutor } from "../desktop/desktop-executor.ts";
import type { GroundingService } from "../grounding/grounding-service.ts";
import type { PerceiveScreen } from "../perception/perceive-screen.ts";
import type { Clock } from "../ports/clock.ts";
import type { ToolResult } from "./contract.ts";
import type { TaskRunState } from "./run-state.ts";

export const MIN_ACTION_BUDGET_MS = 3_000;
export const OBSERVATION_RESERVE_MS = 15_000;
export const WAIT_MAX_MS = 5_000;
export const WAIT_MIN_MS = 200;
export const MAX_SCROLL_STEPS = 10;

export const SUPPORTED_KEYS = [
  "Return",
  "Enter",
  "Tab",
  "shift+Tab",
  "Escape",
  "BackSpace",
  "Delete",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Up",
  "Down",
  "Left",
  "Right",
  "space",
  "ctrl+a",
] as const;

export interface DesktopToolDeps {
  readonly taskId: TaskId;
  readonly executor: DesktopExecutor;
  readonly perception: PerceiveScreen;
  readonly grounding: GroundingService;
  readonly state: TaskRunState;
  readonly clock: Clock;
  readonly deadlineAt: Date;
  readonly signal: AbortSignal;
}

export function remainingMs(deps: DesktopToolDeps): number {
  return deps.deadlineAt.getTime() - deps.clock.now().getTime();
}

export type ActingToolGuard =
  | { readonly ok: true; readonly observation: Observation }
  | { readonly ok: false; readonly refusal: ToolResult };

export function guardActingTool(deps: DesktopToolDeps): ActingToolGuard {
  const observation = deps.state.observation;
  const latest = deps.executor.latestScreenshot;
  if (observation === null || latest === null || latest.observationId !== observation.id) {
    return { ok: false, refusal: freshnessRefusal() };
  }
  if (remainingMs(deps) < MIN_ACTION_BUDGET_MS) return { ok: false, refusal: deadlineRefusal() };
  return { ok: true, observation };
}

function freshnessRefusal(): ToolResult {
  return { status: "refused", message: "the observation is stale: call observe_screen before acting" };
}

export function deadlineRefusal(): ToolResult {
  return { status: "refused", message: "the task deadline is too close; no action was taken" };
}

export function disabledRefusal(label: string): ToolResult {
  return { status: "refused", message: `"${label}" is disabled; nothing was clicked` };
}

export function groundingRefusal(what: string, reason: string, detail: string): ToolResult {
  return { status: "refused", message: `no safe ${what} match (${reason}: ${detail}); nothing was clicked` };
}

export function okResult(message: string, data?: Record<string, unknown>): ToolResult {
  return data === undefined ? { status: "ok", message } : { status: "ok", message, data };
}

export function centerOf(element: ObservedElement): { x: number; y: number } {
  return { x: Math.floor(element.box.x + element.box.w / 2), y: Math.floor(element.box.y + element.box.h / 2) };
}

function fromBatch(results: readonly ActionResult[], success: string): ToolResult {
  const failure = results.find((result) => result.status !== "executed");
  if (failure === undefined) return okResult(success);
  if (failure.status === "interrupted") return { status: "refused", message: `the action was interrupted: ${failure.reason ?? "stopped"}` };
  if (failure.status === "rejected") return { status: "refused", message: `the action was rejected: ${failure.reason ?? "rejected"}` };
  return { status: "failed", message: `the action failed: ${failure.reason ?? failure.status}` };
}

export async function sendBatch(
  deps: DesktopToolDeps,
  batch: Parameters<DesktopExecutor["run"]>[0],
  success: string,
): Promise<ToolResult> {
  deps.state.recordInput();
  const results = await deps.executor.run(batch);
  return fromBatch(results, success);
}

export async function withSubject(result: Promise<ToolResult>, subject: string): Promise<ToolResult> {
  const settled = await result;
  return settled.status === "ok" ? { ...settled, subject } : settled;
}
