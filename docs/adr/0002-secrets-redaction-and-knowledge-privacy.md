# 0002. Secrets, Redaction, and Knowledge Privacy

## Status

Accepted

## Context

The agent receives live credentials on every request (bearer token, desktop URL/password, OpenRouter API key) and reads arbitrary screen content that may display passwords or private records. It also persists task traces, screenshots, evaluation reports, and optional cross-task UI procedures.

## Decision

1. **Constant-time auth on every endpoint:** All HTTP endpoints require `Authorization: Bearer $AGENT_BEARER_TOKEN`, checked in constant time by `isAuthorized`. JSON wire names (`task_id`, `estado`, `resumen`) are mapped strictly in the inbound HTTP controller.
2. **No secret echoing in errors or logs:**
   - HTTP validation errors report failing field paths only, never submitted values.
   - Config validation errors report field names and messages only, never values.
   - `DesktopError`, `ModelCallError`, and `ToolSet` error messages never include API keys, passwords, desktop URLs, request bodies, or response bodies.
   - `Logger` accepts identifiers and statuses only.
3. **Trace and summary redaction:**
   - `TraceRecorder` registers per-task secrets (desktop password plus server credentials such as `bearerToken` and `openRouterApiKey`), applies `redactValue` (deep copy, longest secret matched first so composite secrets are scrubbed whole) before payloads leave the recorder, and forgets task secrets when the task finishes.
   - `AgentLoop` redacts terminal summaries before returning them.
   - `ModelCallEvent` stores identifiers, versions, usage, and outcome only—never prompts, images, or model responses.
   - Trace recording never throws and `flush(timeoutMs)` is bounded so tracing cannot break or indefinitely delay desktop work or shutdown.
   - `evals/runner.ts` redacts secret values from every report field, including check details that quote agent summaries.
4. **In-memory credentials only:** Desktop credentials travel in memory through `TaskScheduler` and are never written to SQLite or artifacts.
5. **Cross-task knowledge safety:**
   - Learning is off by default (`LEARNING_ENABLED = "false"`).
   - Only verified `terminada` tasks may write a knowledge note.
   - Notes store UI target labels only (captured via `ToolResult.subject` on successful grounded actions—never typed values, record selections, or record identities).
   - `appKey` is a hash of the desktop URL so embedded URL tokens are never stored; `screenKey` hashes element kinds and labels only (excluding values).
   - Notes are offered only on the matching starting screen, capped at `MAX_NOTES_PER_APP = 5` / `MAX_NOTES_PER_TASK = 5`, and expire once `now - createdAt >= ttl` (so TTL `0` expires immediately).
   - Notes are strictly advisory: every step still goes through a tool grounded on a fresh observation.
6. **Eval fixture isolation:** `evals/fixtures.ts` owns expected answers; only `toAgentSubmission` output (literal instruction and desktop access) is sent to the agent.

## Consequences

- Secrets cannot leak through HTTP errors, structured logs, traces, summaries, learned notes, or eval reports.
- Cross-task learning cannot carry over stale record data or trigger ungrounded actions.
- Redacting longest-first avoids partial secret fragments surviving in nested strings.
