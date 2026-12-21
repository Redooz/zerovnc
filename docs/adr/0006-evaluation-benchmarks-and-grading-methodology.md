# 0006. Evaluation Benchmarks and Grading Methodology

## Status

Accepted

## Context

The project runs both live end-to-end evaluations against a remote desktop and offline/component benchmarks (`bench:decisions`, `bench:matrix`, `bench:cache`, `bench:state`) to select models, prompts, caching settings, and calibration thresholds without leaking held-out data or exceeding spend budgets.

## Decision

1. **Live end-to-end runner clock and safety:**
   - `evals/runner.ts` resets the desktop *before* starting the 5-minute timer, matching the challenge evaluator's clock. If the reset fails, the desktop state is unknown and the task is recorded as `not_evaluated` without submitting it.
   - Each poll is bounded by remaining budget and never starts once time expires; sleeps never overshoot the deadline.
   - The deadline is checked *before* accepting a terminal result; late responses count as timeouts (`sin_terminar`).
2. **Deterministic grading rules:**
   - `not_evaluated` (missing evidence) never counts as a pass. Summary-based checks still run even when app-state evidence is unavailable.
   - `answer.ts` grades only the first `respuesta:` line. Multi-part answers must match count and order (`;` separated). `normalizeNumber` treats groups of exactly three digits after a separator as thousands (`1.245` -> `1245`), otherwise decimal (`4,5` -> `4.5`); ambiguous forms stay raw so they fail rather than matching by accident.
   - `failure-reasons.ts` strips punctuation and spacing so formatting differences match expected keys.
   - `secrets.ts` checks the summary against an evaluator-owned secret list.
3. **Split discipline, freezing, and spend guard:**
   - Development and held-out case IDs may never overlap (`assertNoSplitLeak`). Held-out metrics are scored only from the held-out bucket.
   - Held-out confirmations run once per round, guarded by a marker file (`held-out-confirmed.json` for round 1, `held-out-confirmed-r<N>.json` for later rounds).
   - `frozenMismatches` refuses to run held-out confirmation if models, prompts, question template, or labels changed since the development freeze.
   - `ledger.ts` tracks cumulative spend across benchmark runs (seeded conservatively with `PRIOR_SPEND_USD = 0.05`) and throws before any call that would exceed the cap.
4. **Component scoring and calibration invariants:**
   - Failed calls (provider, model, perception, malformed answer) have outcome kind `error` and are *never* counted as correct abstentions. Code-level abstentions (e.g., no candidates or too many) remain judgments.
   - `selectWinner` filters to configurations meeting correctness floors (`minAccuracy`) first, then chooses the lowest p50 latency among those within `tolerance` of the best accuracy and abstention correctness. It returns `null` when none qualify.
   - 1D threshold calibration (`chooseThreshold`) breaks ties toward the higher (more conservative) threshold because wrong grounding is costlier than abstaining.
   - 2D `(threshold, minMargin)` calibration (`chooseCalibration`) chooses the grid point nearest the center of the highest-accuracy plateau (in grid steps) to maximize robustness to small probability shifts.
   - `bench:matrix` tests hand-built observations across three variants (base, reversed candidate order, renamed IDs) to verify decisions follow evidence rather than position or ID.
   - `bench:cache` runs provider prompt caching *without* the breakpoint first so it cannot benefit from warm entries written by the breakpoint run.
   - `bench:state` evaluates disabled-control recall and false flags against exhaustive labelled lists; non-exhaustive screens report flags for manual review only.
   - `evals/bench/perception-cache.ts` keys cached perception outputs by screenshot pixels + model + prompt so comparisons share identical evidence and never cache failures.
   - `evals/bench/recording.ts` logs exact wire requests and responses (recording images by size, never inlining bytes).

## Consequences

- Held-out evaluations remain uncontaminated and reproducible against frozen configurations.
- Fast but inaccurate models cannot win selection.
- Failed API calls cannot masquerade as safe abstentions.
