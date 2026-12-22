# 0006. Evaluation Split Freeze and Spend Cap

## Status

Accepted

## Context

Model selection, prompt updates, and threshold calibration rely on component benchmarks (`bench:decisions`, `bench:matrix`, `bench:cache`, `bench:state`) and live end-to-end runs (`evals/runner.ts`). Unchecked reruns can overfit held-out cases or exceed API budgets.

## Decision

Enforce strict development/held-out split isolation, configuration freezing, and a pre-call spend ledger across all benchmarks.

- `assertNoSplitLeak` forbids overlap between development and held-out case IDs; held-out metrics score only from the held-out bucket.
- Held-out confirmations run once per round, guarded by marker files (`held-out-confirmed.json` / `held-out-confirmed-r<N>.json`), and `frozenMismatches` refuses execution if models, prompts, template, or labels drift after the development freeze.
- `evals/bench/ledger.ts` tracks cumulative spend (seeded conservatively with `PRIOR_SPEND_USD = 0.05`) and throws before any call that would exceed the cap.
- Failed API calls record outcome `error`, never a correct abstention. Model selection filters on accuracy floors before latency; 1D threshold ties pick the higher (more conservative) threshold; 2D calibration picks the center of the highest-accuracy plateau.
- Live evaluation resets the desktop *before* starting the 5-minute clock, treats failed resets as `not_evaluated` (redacting error details), grades only the first `answer:` line, and never counts `not_evaluated` as a pass.

## Consequences

- Held-out results stay uncontaminated and traceable to frozen configs.
- Latency gains cannot outweigh accuracy regressions during selection.
- Benchmark runs cannot silently blow past the configured spend cap.
