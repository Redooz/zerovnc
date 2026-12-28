# 0009. Trace-Driven Evals, pass^k Reliability, and Calibrated Semantic Gates

## Status

Proposed (supersedes [ADR 0006](./0006-eval-split-freeze-and-spend-cap.md) upon implementation)

## Context

The initial evaluation suite (`evals/bench/*`, `evals/components/*`, and single-run `evals/runner.ts`) was built before establishing formal trace-analysis, multi-trial reliability, and grader-calibration practices. It suffered from four structural defects:

1. **No trace-driven diagnosis:** Component benches tested assumed issues rather than failure modes observed in real task traces, and end-to-end reports collapsed results into flat pass/fail counts with no per-axis or per-segment breakdown.
2. **No reliability measurement:** Running each **Practice Fixture** once (`n = 1`) hid variance and could not separate consistently hard tasks from flaky agent behavior.
3. **Invalid threshold calibration:** Legacy `evals/bench/cases.json` held only 49 cases (below the 80–100 minimum) with screenshot leakage across splits (`clientes_crear_validacion`), selected thresholds via full-split raw accuracy sweeps without precision/recall minimums, stratified k-fold cross-validation, infeasible-fold tracking, blind inter-expert ceilings, or MDE checks against the untouched `0.50` default, and left **Verification** (`scoreTransition`) completely uncalibrated.
4. **Contract drift:** `evals/cli.ts` pointed to a missing external Spanish fixture directory while the agent and graders had moved to strict English contracts.

## Decision

Replace the legacy component benchmarks with a clean-slate, three-part evaluation architecture under `evals/`, carrying forward only the spend-cap and split-freeze invariants from ADR 0006:

1. **Code-graded `pass^k` reliability runner (`evals/runner/`, `evals/graders/`):**
   - Grade every **Trial** mechanically across six contract axes (`status`, `app_state`, `answer`, `reason_keys`, `secrets`, `execution`) using strict English **Practice Fixtures** with coarse structural **Segments** (`app`, `locale`, `level`, `split`, `task_type`).
   - Require a pre-registered **Reliability Profile** (`k`, `n >= k`, `target`, justification for `n`, default `k = 3`, `n = 5`, `target = 0.80`), compute `pass^1` and `pass^k = C(c, k) / C(n, k)` per task and per **Segment** (never averaging across tasks before exponentiating), and enforce strict **Trial** independence (`LEARNING_ENABLED=false` during reliability runs; **Knowledge Note** reuse is evaluated in a separate cross-task suite).
   - Provide an explicit `smoke` mode (`n = 1`) for fast functional sanity checks that refuses to emit `pass^k` figures.
   - Classify transient vs. permanent poll errors and fail fast on non-retryable client/auth/parse errors (resolving issue #18).

2. **Trace-driven error analysis with bidirectional Langfuse integration (`evals/diagnosis/`):**
   - Start with an **empty** failure-mode taxonomy and zero speculative semantic evaluators.
   - Push redacted **Trial** traces, check verdicts, and **Segment** metadata to a local Langfuse v4 instance through an optional `EvalTelemetrySink` port (graceful no-op when unconfigured), perform human open/axial coding and blind labeling there, and pull frozen label snapshots back via `LabelSource` for reproducible offline saturation tracking (30/50/100+ traces), **Gulf** tagging, and single-lever baseline-vs-after comparisons per axis and per **Segment**.

3. **Strict statistical calibration engine for Semantic Gates (`evals/calibration/`):**
   - Gate mechanical checks in code first; use **Decision Models** (`BooleanQuestion` for binary trace-discovered semantic judges, `ChoiceQuestion` for **Grounding**, `ScoreQuestion` for **Verification**) only where judgment is genuinely semantic, saving raw probabilities per **Trial**.
   - Enforce all statistical invariants in code with **zero hardcoded precision, recall, agreement, or MDE defaults**: every **Calibration Run** must explicitly pre-register its own error-cost bars before scoring and satisfy `>= 80` blind human-labeled trials, session/screen-disjoint splits, a double-labeled inter-expert ceiling, frozen rubric/grader/extraction/score-matrix versions, stratified k-fold CV with hard precision/recall minimums and infeasible-fold reporting, one-shot **Holdout Split** evaluation vs. the untouched `0.50` default requiring improvement `>= MDE`, and optional out-of-fold probability calibration only when scores are read as confidence.

4. **Carryover operational invariants and mutation gate:**
   - Retain a configurable pre-call spend-cap ledger (`EVAL_SPEND_CAP_USD`) and frozen-config + one-shot holdout guards, deleting all legacy `evals/bench/*` scripts, cases, and tests upon implementation.
   - Expand Stryker's 80% mutation gate from `evals/runner.ts` alone to all pure deterministic core modules under `evals/`.

## Considered Options

- **Patch legacy `evals/bench/*` in place:** Rejected because its 49-case dataset leaked screens across splits, its raw images are absent, and its accuracy-sweep selection logic conflicts directly with precision/recall-minimum k-fold calibration.
- **Hardcode precision/recall/MDE defaults per gate:** Rejected because error-cost tolerances are product decisions that must be derived and pre-registered once real traces reveal failure costs rather than guessed upfront.
- **Maintain dual Spanish/English fixture and Control Plane adapters:** Rejected in favor of strict English contracts across `zerovnc` and its upcoming self-hosted **Sandbox** (`docs/sandbox-glossary-and-spec`).
- **One-way Langfuse export with local-only manual coding files:** Rejected in favor of bidirectional sync so human open/axial coding and blind annotation happen in Langfuse's UI while pulled JSON snapshots preserve deterministic, offline, version-frozen calibration.

## Consequences

- `evals/` stays strictly decoupled from `src/domain` and `src/application`, and `bun test` remains 100% deterministic with zero network or Langfuse calls.
- No semantic judge can be promoted or quoted in `pass^k` reliability numbers until it passes blind expert agreement and calibrated holdout gating.
- Once implementation deletes `evals/bench/*`, [ADR 0006](./0006-eval-split-freeze-and-spend-cap.md) will be removed and this ADR's status promoted to `Accepted`.
- The draft **Sandbox** spec (`docs/sandbox-glossary-and-spec`) will need matching English field names (`expected_diff`, `allowlist`, `checks[].name`, `checks[].detail`) before live integration.
