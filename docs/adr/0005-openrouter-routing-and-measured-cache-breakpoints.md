# 0005. OpenRouter Routing and Measured Cache Breakpoints

## Status

Accepted

## Context

All perception, decision, and planner calls route through OpenRouter. Different routes vary in prompt caching support, token budgets, and transient error behavior, and retries must respect the hard task deadline.

## Decision

Centralize all model calls behind configuration-driven OpenRouter routing with measured-only explicit cache breakpoints.

- Model IDs come strictly from validated environment config (`src/bootstrap/config.ts`; routes are constructed in `src/bootstrap/models.ts`); adapters hold no default model IDs.
- Only retryable provider failures (5xx, 429, 408, transport errors) retry with abortable backoff; cancellation and deadline aborts never retry, never fall back, and prevent new planner requests from starting.
- Token caps reflect live run measurements: `PERCEPTION_MAX_TOKENS = 8_000` (truncated `finish_reason: "length"` replies are rejected) and `PLANNER_MAX_TOKENS = 2_000`.
- `supportsExplicitCacheBreakpoint` emits Anthropic-style `cache_control: { type: "ephemeral" }` breakpoints *only* for routes where live measurements confirmed cache reads (currently Anthropic models). Routes without measured cache reads receive plain system text until re-verified.
- Task-scoped `PerceptionFrameCache` hashes exact pixel bytes, dimensions, model chain, and prompt/schema version to skip redundant model calls on pixel-identical frames without ever skipping fresh capture or caching failures.

## Consequences

- Switching models requires config changes plus passing component benchmarks, never adapter edits.
- Retries and fallbacks stay bounded by the task deadline.
- Provider cache headers are never sent speculatively to routes that ignore or penalize them.
