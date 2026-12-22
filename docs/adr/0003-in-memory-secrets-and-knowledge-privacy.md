# 0003. In-Memory Secrets and Knowledge Privacy

## Status

Accepted

## Context

Every task carries live credentials (bearer token, desktop URL/password, OpenRouter API key) while reading arbitrary screen content and persisting traces, screenshots, evaluation reports, and optional UI knowledge notes.

## Decision

Credentials stay strictly in memory and never reach SQLite, artifacts, logs, summaries, learned notes, or evaluation reports.

- Every HTTP endpoint checks `Authorization: Bearer $AGENT_BEARER_TOKEN` in constant time; validation errors emit field paths only, never submitted values.
- Desktop credentials traverse `TaskScheduler` in memory and are never written to SQLite or artifacts.
- `TraceRecorder` redacts payloads longest-secret-first via `redactValue` before leaving the recorder and forgets per-task secrets on completion; `runAgentLoop` (via `finishOutcome`) redacts terminal summaries and `evals/runner.ts` redacts every report field (including `notRun` reset errors).
- `ModelCallEvent` stores identifiers, versions, usage, and outcome only—never prompts, images, or model replies.
- Cross-task learning is off by default (`LEARNING_ENABLED = "false"`). Only verified `done` tasks may write a note; notes store UI target labels only (no typed values or record identities), key apps by hashed URL (`appKeyOf`) and screens by hashed visible kind/label shape (`screenKeyOf`), cap at `MAX_NOTES_PER_APP = 5` / `MAX_NOTES_PER_TASK = 5`, and expire once `now - createdAt >= ttl`.

## Consequences

- Composite or overlapping secrets cannot leave trailing fragments after redaction.
- Cross-task notes cannot leak record data, credentials, or trigger ungrounded actions.
- Tracing failures cannot block or crash desktop execution.
