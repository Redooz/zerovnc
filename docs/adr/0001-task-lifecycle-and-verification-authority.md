# 0001. Task Lifecycle and Verification Authority

## Status

Accepted

## Context

An autonomous desktop agent drives a remote GUI over a hard task deadline (`TASK_TIMEOUT_MS`, 5 minutes). The LLM planner proposes tool calls, but LLM outputs can hallucinate success, repeat actions without observing, or stall mid-task. At the same time, desktop leases, background workers, and SQLite persistence must stay consistent across cancellations, timeouts, and process crashes.

## Decision

1. **Loop-owned terminal status:** Only `AgentLoop` / `ExecuteTask` may transition a task to `terminada` or `fallida`. The planner's claim of success is never trusted. The only path to `terminada` is current verification evidence confirming every completion condition is supported.
2. **Automatic verification on premature stop:** If the planner ends its turn without calling a tool while a plan exists and verification is not current, the loop invokes `verifyNow` itself. After `MAX_IDLE_CYCLES = 2` consecutive idle turns while verification is not passing, the loop stops with the unsupported facts. `nextStepAfterVerification` tells the planner how to recover from a failed or stale check.
3. **Input-version freshness invariant:** `TaskRunState.recordInput()` is called *before* any desktop input is sent, whether or not the batch succeeds. Every input clears the current observation and increments `inputVersion`, invalidating all earlier observations and verifications (including those taken earlier in the same planning cycle).
4. **Sequential, observation-bound execution:** `DesktopExecutor` accepts actions only for the latest observation. The first non-executed action ends a batch and marks remaining actions discarded. Acting tools (`acts: true`) end the planning cycle (`shouldEndCycle()`) so the next decision is always made from a fresh observation. `MIN_ACTION_BUDGET_MS = 3_000` is required before sending input, and `OBSERVATION_RESERVE_MS = 15_000` is reserved for reading the screen after waits.
5. **Terminal ordering guarantee:** `ExecuteTask` releases the desktop lease, closes the session, clears the task-scoped frame cache, and flushes pending trace writes (bounded by `TRACE_FLUSH_BEFORE_STATUS_MS = 2_000`) *before* persisting the terminal status.
6. **Monotonic terminal persistence:** `finishTask` rejects transitions out of terminal states, and `SqliteTaskRepository.save` checks and writes in a single transaction so concurrent writers cannot overwrite a terminal task.
7. **No orphaned `en_curso` tasks:** If scheduling fails, `SubmitTask` immediately marks the task `fallida`. On startup, `FailInterruptedTasks` marks any remaining `en_curso` tasks `fallida`.
8. **Exclusive per-desktop ownership:** `DesktopOwnership` enforces FIFO waiting per desktop key (e.g., URL). All state transitions are synchronous. A task whose deadline passes while queued fails with `expired` without touching the desktop. `close(graceMs)` refuses new acquisitions, rejects queued waiters, cancels held leases, and bounds waiting by `SHUTDOWN_GRACE_MS = 3_000`.
9. **Deterministic transcript compaction:** Before every planning cycle, `compactTranscript` deterministically trims the transcript without calling a model. It preserves pinned entries, the newest `keepRecent` entries, and more text for `KEEP_FULL_TOOLS` (`set_plan`, `verify_result`, `report_blocker`). When still over budget (minus `NOTE_RESERVE_CHARS`), it drops the oldest whole units (assistant turn + its tool results together) so tool results are never orphaned.

## Consequences

- Tasks cannot falsely report `terminada` from a model claim or stale verification.
- Any desktop failure mid-batch still forces re-observation before acting again.
- Shutdown and crash recovery leave no desktop lease held or task permanently stuck in `en_curso`.
- Tool call/result pairing in the planner transcript remains valid regardless of task length.
