import type { TraceEventKind } from "../../domain/execution/types.ts";
import type { DesktopAccess } from "../../domain/tasks/contracts.ts";
import { finishTask, isTerminal, type Task, type TaskId } from "../../domain/tasks/task.ts";
import { runAgentLoop } from "../agent/agent-loop.ts";
import type { ExecutorTiming } from "../desktop/desktop-executor.ts";
import { DesktopOwnership, type DesktopLease } from "../desktop/desktop-ownership.ts";
import type { PerceptionFrameCache } from "../perception/frame-cache.ts";
import type { ArtifactStore } from "../ports/artifact-store.ts";
import type { Clock } from "../ports/clock.ts";
import type { DesktopSession, DesktopSessionFactory } from "../ports/desktop-session.ts";
import type { IdGenerator } from "../ports/id-generator.ts";
import type { TaskRepository } from "../ports/task-repository.ts";
import { TraceRecorder } from "../trace/trace-recorder.ts";
import {
  buildTaskRuntime,
  failTaskAfterError,
  loadLearnedNotes,
  outcomeForQueueError,
  outcomeForRunError,
  outcomeFromLoop,
  saveLearnedNote,
  TRACE_FLUSH_BEFORE_STATUS_MS,
  traceModelCallEvent,
  type AgentRuntime,
  type TaskOutcome,
} from "./task-runtime.ts";

export {
  CANCELLED_SUMMARY,
  DEADLINE_SUMMARY,
  EXPIRED_QUEUE_SUMMARY,
  INTERNAL_ERROR_SUMMARY,
  MAX_NOTES_PER_TASK,
  TRACE_FLUSH_BEFORE_STATUS_MS,
  type AgentRuntime,
} from "./task-runtime.ts";

export interface ExecuteTaskInput {
  readonly taskId: TaskId;
  readonly desktop: DesktopAccess;
  readonly signal: AbortSignal;
}

export interface ExecuteTaskDeps {
  readonly repository: TaskRepository;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly ownership: DesktopOwnership;
  readonly sessions: DesktopSessionFactory;
  readonly trace: TraceRecorder;
  readonly artifacts: ArtifactStore;
  readonly agent: AgentRuntime;
  readonly executorTiming?: ExecutorTiming;
}

export class ExecuteTask {
  private readonly taskSpans = new Map<TaskId, string>();

  constructor(private readonly deps: ExecuteTaskDeps) {}

  async execute(input: ExecuteTaskInput): Promise<void> {
    try {
      this.record(input.taskId, "task_received", {});
      const task = await this.deps.repository.findById(input.taskId);
      if (task === null || isTerminal(task.status)) return;
      this.deps.trace.addSecret(task.id, input.desktop.password);
      this.taskSpans.set(task.id, this.record(task.id, "task_started", {}));
      const outcome = await this.runOnDesktop(task, input);
      await this.finish(task, input.desktop, outcome);
    } catch (error) {
      await failTaskAfterError(this.deps.repository, this.deps.clock, input.taskId);
      throw error;
    } finally {
      this.deps.trace.forgetSecrets(input.taskId);
      this.taskSpans.delete(input.taskId);
    }
  }

  private async finish(task: Task, desktop: DesktopAccess, outcome: TaskOutcome): Promise<void> {
    this.record(task.id, "task_finished", { status: outcome.status, summary: outcome.summary });
    await this.deps.trace.flush(TRACE_FLUSH_BEFORE_STATUS_MS);
    await this.deps.repository.save(finishTask(task, outcome.status, outcome.summary, this.deps.clock.now()));
    await saveLearnedNote(this.deps.agent, task.id, desktop, outcome, this.record);
  }

  private async runOnDesktop(task: Task, input: ExecuteTaskInput): Promise<TaskOutcome> {
    const requestedAt = this.deps.clock.now().getTime();
    this.record(task.id, "desktop_queued", {});
    let lease: DesktopLease;
    try {
      lease = await this.deps.ownership.acquire({
        key: input.desktop.url,
        deadlineAt: task.deadlineAt,
        signal: input.signal,
      });
    } catch (error) {
      return outcomeForQueueError(error, task.id, this.record);
    }

    this.record(task.id, "desktop_acquired", { waited_ms: this.deps.clock.now().getTime() - requestedAt });
    let session: DesktopSession | null = null;
    let frameCache: PerceptionFrameCache | null = null;
    try {
      session = await this.deps.sessions.connect(input.desktop, lease.signal);
      this.record(task.id, "desktop_connected", { screen: session.screen });
      const runtime = buildTaskRuntime(this.deps, task, session, lease.signal, this.taskSpans.get(task.id) ?? null, this.record);
      frameCache = runtime.frameCache;
      const notes = await loadLearnedNotes(this.deps.agent, input.desktop.url);
      const loopOutcome = await runAgentLoop({
        instruction: task.instruction,
        planner: this.deps.agent.planner,
        tools: runtime.tools,
        toolDeps: runtime.toolDeps,
        clock: this.deps.clock,
        signal: lease.signal,
        deadlineAt: task.deadlineAt,
        trace: (kind, payload) => {
          this.record(task.id, kind as TraceEventKind, payload);
        },
        onModelCall: (event) => traceModelCallEvent(this.record, task.id, event),
        secrets: [input.desktop.password],
        notes,
      });
      return outcomeFromLoop(loopOutcome, task.id, lease.signal, runtime.toolDeps.state, this.record);
    } catch (error) {
      return outcomeForRunError(error, task.id, lease.signal, this.record);
    } finally {
      frameCache?.clear();
      if (session !== null) {
        await session.close().catch(() => undefined);
        this.record(task.id, "desktop_disconnected", {});
      }
      lease.release();
      this.record(task.id, "desktop_released", {});
    }
  }

  private readonly record = (taskId: TaskId, kind: TraceEventKind, payload: Record<string, unknown>): string => {
    return this.deps.trace.record({ taskId, kind, payload });
  };
}
