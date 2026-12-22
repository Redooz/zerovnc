import { DesktopError } from "../../domain/desktop/errors.ts";
import type { TraceEventKind } from "../../domain/execution/types.ts";
import type { DesktopAccess } from "../../domain/tasks/contracts.ts";
import { finishTask, isTerminal, type Task, type TaskId, type TerminalStatus } from "../../domain/tasks/task.ts";
import { DEADLINE_SUMMARY, type LoopOutcome } from "../agent/outcomes.ts";
import { DesktopExecutor, type ExecutorTiming } from "../desktop/desktop-executor.ts";
import { DesktopOwnershipError } from "../desktop/desktop-ownership.ts";
import { GroundingService, type GroundingDeps } from "../grounding/grounding-service.ts";
import { appKeyOf } from "../knowledge/knowledge.ts";
import { PerceptionFrameCache } from "../perception/frame-cache.ts";
import { PerceiveScreen, type PerceiveScreenDeps } from "../perception/perceive-screen.ts";
import type { AgentPlanner } from "../ports/agent-planner.ts";
import type { ArtifactStore } from "../ports/artifact-store.ts";
import type { Clock } from "../ports/clock.ts";
import type { DesktopSession } from "../ports/desktop-session.ts";
import type { IdGenerator } from "../ports/id-generator.ts";
import type { KnowledgeNote, KnowledgeRepository } from "../ports/knowledge-repository.ts";
import type { ModelCallEvent } from "../ports/model-call-observer.ts";
import type { TaskRepository } from "../ports/task-repository.ts";
import { createTaskToolSet, type DesktopToolDeps } from "../tools/desktop-tools.ts";
import type { ToolSet } from "../tools/contract.ts";
import { TaskRunState } from "../tools/run-state.ts";
import type { TraceRecorder } from "../trace/trace-recorder.ts";

export const CANCELLED_SUMMARY = "Task interrupted: the service is shutting down.";
export const INTERNAL_ERROR_SUMMARY = "Internal error during execution; the task was not completed.";
export const EXPIRED_QUEUE_SUMMARY =
  "The task expired while waiting for the desktop; no actions were sent to the desktop.";
export { DEADLINE_SUMMARY };

export const MAX_NOTES_PER_TASK = 5;
export const TRACE_FLUSH_BEFORE_STATUS_MS = 2_000;

export interface AgentRuntime {
  readonly planner: AgentPlanner;
  readonly perception: Omit<PerceiveScreenDeps, "cache" | "observe">;
  readonly perceptionCacheVersion: string;
  readonly grounding: Omit<GroundingDeps, "observe">;
  readonly frameCache: { readonly maxEntries: number; readonly ttlMs: number };
  readonly knowledge?: KnowledgeRepository;
  readonly learning?: boolean;
}

export interface TaskOutcome {
  readonly status: TerminalStatus;
  readonly summary: string;
  readonly note?: { readonly steps: readonly string[]; readonly screenKey: string };
}

export type TaskTraceFn = (taskId: TaskId, kind: TraceEventKind, payload: Record<string, unknown>) => string;

export interface TaskRuntimeDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly trace: TraceRecorder;
  readonly artifacts: ArtifactStore;
  readonly agent: AgentRuntime;
  readonly executorTiming?: ExecutorTiming;
}

export interface BuiltTaskRuntime {
  readonly frameCache: PerceptionFrameCache;
  readonly toolDeps: DesktopToolDeps & { state: TaskRunState };
  readonly tools: ToolSet;
}

export function buildTaskRuntime(
  deps: TaskRuntimeDeps,
  task: Task,
  session: DesktopSession,
  signal: AbortSignal,
  parentSpanId: string | null,
  record: TaskTraceFn,
): BuiltTaskRuntime {
  const executor = new DesktopExecutor({
    session,
    clock: deps.clock,
    ids: deps.ids,
    screen: session.screen,
    signal,
    deadlineAt: task.deadlineAt,
    timing: deps.executorTiming,
    trace: {
      taskId: task.id,
      recorder: deps.trace,
      artifacts: deps.artifacts,
      parentSpanId,
    },
  });
  const frameCache = new PerceptionFrameCache({ ...deps.agent.frameCache, clock: deps.clock });
  const observe = (event: ModelCallEvent): void => {
    traceModelCallEvent(record, task.id, event);
  };
  const perception = new PerceiveScreen({
    ...deps.agent.perception,
    observe,
    cache: { store: frameCache, version: deps.agent.perceptionCacheVersion },
  });
  const grounding = new GroundingService({ ...deps.agent.grounding, observe });
  const state = new TaskRunState();
  const toolDeps: DesktopToolDeps & { state: TaskRunState } = {
    taskId: task.id,
    executor,
    perception,
    grounding,
    state,
    clock: deps.clock,
    deadlineAt: task.deadlineAt,
    signal,
  };
  const tools = createTaskToolSet(toolDeps, {
    now: () => deps.clock.now().getTime(),
    onInvocation: (invocation) => {
      if (invocation.subject !== undefined && invocation.status === "ok") state.noteActed(invocation.subject);
      record(task.id, "tool_invocation", {
        tool: invocation.tool,
        invocation_id: invocation.invocationId,
        tool_version: invocation.version,
        status: invocation.status,
        message: invocation.message,
        reason: invocation.reason,
        duration_ms: invocation.durationMs,
      });
    },
  });
  return { frameCache, toolDeps, tools };
}

export async function loadLearnedNotes(agent: AgentRuntime, desktopUrl: string): Promise<readonly KnowledgeNote[]> {
  const repository = agent.knowledge;
  if (repository === undefined || agent.learning !== true) return [];
  try {
    return await repository.forApp(appKeyOf(desktopUrl), MAX_NOTES_PER_TASK);
  } catch {
    return [];
  }
}

export async function saveLearnedNote(
  agent: AgentRuntime,
  taskId: TaskId,
  desktop: DesktopAccess,
  outcome: TaskOutcome,
  record: TaskTraceFn,
): Promise<void> {
  const repository = agent.knowledge;
  if (repository === undefined || agent.learning !== true || outcome.note === undefined) return;
  try {
    await repository.save({ appKey: appKeyOf(desktop.url), screenKey: outcome.note.screenKey, steps: outcome.note.steps, taskId });
    record(taskId, "knowledge_saved", { steps: outcome.note.steps.length });
  } catch (error) {
    record(taskId, "knowledge_error", { reason: error instanceof Error ? error.name : "unknown" });
  }
}

export function traceModelCallEvent(record: TaskTraceFn, taskId: TaskId, event: ModelCallEvent): void {
  record(taskId, "model_call", {
    role: event.role,
    observation_id: event.observationId,
    question_id: event.questionId,
    configured_model: event.configuredModel,
    served_by: event.servedBy,
    prompt_version: event.promptVersion,
    fallback_reason: event.fallbackReason,
    prompt_tokens: event.promptTokens,
    completion_tokens: event.completionTokens,
    cost_usd: event.costUsd,
    latency_ms: event.latencyMs,
    outcome: event.outcome,
    failure: event.failure,
  });
}

export function outcomeForQueueError(error: unknown, taskId: TaskId, record: TaskTraceFn): TaskOutcome {
  if (!(error instanceof DesktopOwnershipError)) throw error;
  if (error.reason === "expired") {
    record(taskId, "desktop_expired", {});
    record(taskId, "deadline_reached", { while: "queued" });
    return { status: "failed", summary: EXPIRED_QUEUE_SUMMARY };
  }
  record(taskId, "cancelled", { while: "queued" });
  return { status: "failed", summary: CANCELLED_SUMMARY };
}

export function outcomeForRunError(
  error: unknown,
  taskId: TaskId,
  signal: AbortSignal,
  record: TaskTraceFn,
): TaskOutcome {
  if (signal.aborted) return { status: "failed", summary: summaryAfterAbort(taskId, signal, record) };
  if (error instanceof DesktopError) {
    record(taskId, "error", { reason: error.kind });
    return {
      status: "failed",
      summary: `The desktop did not respond properly (${error.kind}); no actions were taken.`,
    };
  }
  throw error;
}

export function outcomeFromLoop(
  outcome: LoopOutcome,
  taskId: TaskId,
  signal: AbortSignal,
  state: TaskRunState,
  record: TaskTraceFn,
): TaskOutcome {
  if (outcome.kind === "stopped") {
    return { status: "failed", summary: summaryAfterAbort(taskId, signal, record) };
  }
  const note =
    outcome.status === "done" && state.startScreenKey !== null && state.actedSubjects.length > 0
      ? { steps: [...state.actedSubjects], screenKey: state.startScreenKey }
      : undefined;
  return { status: outcome.status, summary: outcome.summary, note };
}

function summaryAfterAbort(taskId: TaskId, signal: AbortSignal, record: TaskTraceFn): string {
  const reason = signal.reason;
  if (reason instanceof DesktopError && reason.kind === "timeout") {
    record(taskId, "deadline_reached", { while: "active" });
    return DEADLINE_SUMMARY;
  }
  record(taskId, "cancelled", { while: "active" });
  return CANCELLED_SUMMARY;
}

export async function failTaskAfterError(repository: TaskRepository, clock: Clock, taskId: TaskId): Promise<void> {
  try {
    const task = await repository.findById(taskId);
    if (task !== null && !isTerminal(task.status)) {
      await repository.save(finishTask(task, "failed", INTERNAL_ERROR_SUMMARY, clock.now()));
    }
  } catch {
  }
}
