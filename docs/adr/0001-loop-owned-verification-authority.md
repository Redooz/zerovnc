# 0001. Loop-Owned Verification Authority

## Status

Accepted

## Context

The LLM planner proposes tool calls against a remote desktop under a hard task deadline (`TASK_TIMEOUT_MS`, 5 minutes). A planner can claim success prematurely, skip re-observation after input, or stall mid-task.

## Decision

During task execution, only `runAgentLoop` / `ExecuteTask` may transition a task from `in_progress` to `done` or `failed` (operational failure exceptions are listed below).

- A task reaches `done` only when current verification evidence (`inputVersion` and `planVersion` match the last input and plan) reports every completion condition `supported`.
- Tools enforce observation freshness, `MIN_ACTION_BUDGET_MS = 3_000`, and `OBSERVATION_RESERVE_MS = 15_000`, and call `TaskRunState.recordInput()` *before* sending input.
- If the planner ends a turn with an active plan and stale or missing verification, the loop invokes `verifyNow` itself and stops after `MAX_IDLE_CYCLES = 2` unproductive idle turns.
- `ExecuteTask` releases the desktop lease, closes the session, clears the frame cache, and flushes traces (`TRACE_FLUSH_BEFORE_STATUS_MS = 2_000`) *before* persisting the terminal status.
- `finishTask` rejects transitions out of terminal states, and `SqliteTaskRepository.save` enforces monotonicity transactionally; `SubmitTask` marks unscheduled tasks `failed` and `FailInterruptedTasks` sweeps leftover `in_progress` tasks at startup.

## Consequences

- No model self-report or stale verification can finish a task as `done`.
- Shutdown and crash recovery leave no desktop lease held or task orphaned in `in_progress`.
- Acting tools end the planning cycle so the next decision always sees a fresh observation.
