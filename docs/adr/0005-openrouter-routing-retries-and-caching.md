# 0005. OpenRouter Routing, Retries, and Caching

## Status

Accepted

## Context

All model calls (perception, decision, and tool-calling planning) route exclusively through OpenRouter. Different OpenRouter routes behave differently on prompt caching, token limits, and transient errors, and model calls must always honor the task's hard deadline.

## Decision

1. **Configuration-driven model routing:**
   - Adapters have no default model IDs; all model identifiers come from validated environment configuration (`DEFAULT_MODELS`, constrained by `MODEL_ID_PATTERN`).
   - One `OpenRouterClient` serves both `/api/v1` chat completions (preserving the base path) and `/api/alpha/decisions`.
   - `OPENROUTER_PROVIDER_SORT` supports `"throughput"`, `"latency"`, `"price"`, or `"none"` (defaulting to OpenRouter's load balancing).
2. **Failure taxonomy, retries, and fallback:**
   - `ModelFailureKind` classifies errors into `cancelled`, `timeout`, `provider`, and `malformed`.
   - Only retryable provider failures (HTTP 5xx, 429, 408, transport errors) are retried by `withRetry`, with backoff sleep abortable by the caller's signal and logged via `onRetry`.
   - `callWithFallback` tries the fallback model once on eligible failures.
   - Cancellation and task deadline aborts *never* retry, *never* trigger fallback, and prevent new planner requests from starting (`if (input.signal.aborted)`). Each planner request's timeout is capped by `remainingMs()`, and `PERCEPTION_TIMEOUT_MS = 60_000`.
3. **Planner token cap and Pi adapter boundary:**
   - `PLANNER_MAX_TOKENS = 2_000` because live runs showed an 800-token cap truncated replies mid tool call, surfacing as malformed replies that failed tasks. Idle loops are bounded by `MAX_IDLE_CYCLES`, not token caps.
   - The Pi adapter (`@earendil-works/pi-agent-core`) holds no task state. The application owns the transcript, system instructions, state snapshots, and tools. `openrouter-stream.ts` encodes failures in the stream (never throws), sends text parts only to the planner, and returns only assistant turns and tool results via `fromPiMessages`. Application tool status (`ok`, `refused`, `failed`) travels in `details.status`.
4. **Explicit provider prompt caching:**
   - `supportsExplicitCacheBreakpoint` enables Anthropic-style `cache_control: { type: "ephemeral" }` breakpoints *only* for routes where live measurement confirmed cache reads (currently Anthropic models; DeepSeek, JEV, and Luna Decisions reported no cache usage and must be re-verified before adding).
   - The breakpoint is placed immediately after the stable system instruction prefix, before the screenshot and observation id that change on every call.
5. **Local exact-frame perception cache:**
   - `PerceptionFrameCache` is task-scoped (created per task and cleared when the task finishes), LRU-evicted, and TTL-bounded (not exceeding the task deadline).
   - Cache key hashes exact pixel bytes, dimensions, model chain, and prompt/schema version—excluding observation id, capture time, and frame revision so hits are rebound to the new frame's identity.
   - It never skips a fresh capture or repaint wait; it only skips redundant perception model calls when the screen is pixel-identical.
   - Only drafts that passed observation validation are cached, never failures or abstentions.

## Consequences

- Switching models requires only env config changes (subject to component evals).
- Deadlines are respected even across retries, fallbacks, and planner tool loops.
- Caching avoids wasted spend and latency without serving stale screens or unsupported provider headers.
