# Evals Overhaul Specification

**Status:** Draft (pending user approval before implementation)
**Related docs:** [GLOSSARY.md](../../GLOSSARY.md), [ADR 0001](../adr/0001-loop-owned-verification-authority.md), [ADR 0002](../adr/0002-code-grounded-bounded-decisions.md), [ADR 0003](../adr/0003-in-memory-secrets-and-knowledge-privacy.md), [ADR 0006](../adr/0006-eval-split-freeze-and-spend-cap.md) (to be superseded), [ADR 0008](../adr/0008-stryker-mutation-testing-setup.md), [ADR 0009](../adr/0009-trace-driven-evals-pass-k-and-calibrated-judges.md), `docs/specs/sandbox-environment.md` (on branch `docs/sandbox-glossary-and-spec`)

---

## 1. Problem Statement

Today's `evals/` suite cannot answer the three questions required to engineer and ship `zerovnc` reliably:

1. **Why is the agent actually failing? (`eval-diagnosis`)**
   There is no trace-based error-analysis pipeline linking live runs to SQLite `TraceEvent`s, no open/axial coding workflow, no named **Failure Mode** taxonomy with **Gulf** tags or **Saturation** tracking, and no per-axis / per-**Segment** single-lever comparison. Legacy component benches (`evals/bench/*`) were invented around assumed problems instead of observed traces.
2. **Does the agent work every time a user needs it to? (`pass-k-reliability`)**
   The live runner executes each **Practice Fixture** once (`n = 1`), producing flat `pass / fail / not_evaluated` counts. It cannot measure `pass^1` alongside `pass^k`, separate hard tasks from flaky variance, enforce **Trial** independence against **Knowledge Note** leakage (`LEARNING_ENABLED`), or fail fast on permanent poll errors (GitHub issue #18).
3. **Can we trust our Semantic Gates and judges? (`grader-calibration`)**
   Legacy `evals/bench/cases.json` contains only 49 cases (below the 80–100 minimum), leaks screenshots across `development` and `held_out` (`clientes_crear_validacion`), lacks raw images in the workspace, and optimizes raw accuracy on the full development split—with no blind expert agreement ceiling, no stratified k-fold cross-validation, no pre-registered precision/recall minimums, no infeasible-fold tracking, and no holdout MDE comparison against the untouched `0.50` default. Meanwhile, production **Verification** (`GroundingService.scoreTransition`) has zero evaluation or calibration coverage.
4. **Contract drift:**
   `evals/cli.ts` defaults to a nonexistent external Spanish fixture path (`../frontier-reto-1/pruebas`) even though `zerovnc` moved to strict English contracts (`status: "done" | "failed"`, `answer:`, `PracticeFixtureSchema`).

---

## 2. Solution Overview

Rebuild `evals/` from scratch as a clean, hexagonal evaluation system with three cohesive layers—starting from zero local traces, strictly English throughout, app-agnostic, and aligned with the planned self-hosted **Sandbox**:

1. **End-to-End Reliability Evaluation:** Code-graded across all six mechanical acceptance axes (`status`, `app_state`, `answer`, `reason_keys`, `secrets`, `execution`) with pre-registered `pass^k` **Reliability Profiles**, strict **Trial** independence, explicit `smoke` mode (`n = 1`, refuses to emit `pass^k`), fail-fast poll error classification, and per-task + per-**Segment** reporting.
2. **Trace Error Analysis & Langfuse v4 Integration:** Exports redacted SQLite traces, check outcomes, and **Segment** metadata to the local self-hosted Langfuse v4 stack (`http://127.0.0.1:3000`) via an optional adapter, supports human open/axial coding and blind labeling in Langfuse, and pulls frozen label snapshots back for reproducible offline **Saturation** tracking (30/50/100+ traces), **Failure Mode** taxonomy with **Gulf** tags, and single-lever baseline-vs-after reporting. Starts strictly empty of speculative failure modes or evaluators.
3. **Statistical Calibration Engine for Semantic Gates & Decision-Model Judges:** A reusable offline statistical engine enforcing every `grader-calibration` invariant with **zero hardcoded precision, recall, agreement, or MDE defaults** (every **Calibration Run** must explicitly pre-register its own error-cost bars before scoring). Wired to `zerovnc`'s active **Semantic Gates** (**Grounding** `selectControl`/`selectField`, **Verification** `scoreTransition`), a reusable **Decision Model** binary judge (`BooleanQuestion`) for trace-discovered semantic failure modes, and a mechanical disabled-state perception audit.

All legacy `evals/bench/*` and `evals/components/*` files are deleted, carrying forward only the configurable spend-cap ledger and frozen-config + one-shot holdout guards, with Stryker's 80% mutation gate expanded to all pure deterministic core modules in `evals/`.

---

## 3. User Stories

1. As an agent engineer, I want to run a pre-registered multi-trial reliability suite (`k = 3`, `n = 5`, target `pass^3 >= 0.80`) against the **Sandbox**, so that I know whether `zerovnc` succeeds consistently rather than once by luck.
2. As an agent engineer, I want `pass^1` and `pass^k` computed per **Practice Fixture** and reported per **Segment** (`app`, `locale`, `level`, `split`, `task_type`) without ever averaging per-trial rates across tasks before exponentiating, so that a consistently failing or flaky task cannot hide inside a healthy average.
3. As an agent engineer, I want an explicit `smoke` mode (`n = 1`) that clearly labels runs as non-reliability diagnostics and refuses to emit `pass^k` scores, so that I can sanity-check wiring quickly without mistaking one green run for reliability.
4. As an agent engineer, I want reliability runs to enforce **Trial** independence—resetting the **Sandbox** before each **Trial** and refusing to run with `LEARNING_ENABLED=true`—so that **Knowledge Notes** from Trial 1 never inflate `pass^k` on Trials 2..n.
5. As an agent engineer, I want **Knowledge Note** cross-task learning evaluated in a dedicated, explicitly labeled non-independent mode, so that learning gains are measured honestly without corrupting `pass^k` figures.
6. As an agent engineer, I want every end-to-end **Trial** graded mechanically in code across `status` (flagging false successes), `app_state` (expected diff, no unrequested edits, no duplicates), `answer` (numeric and semicolon multi-value rules), `reason_keys`, `secrets`, and `execution` (deadline + classified poll errors), so that end-to-end acceptance requires zero LLM-as-judge spend or variance.
7. As an agent engineer, I want the polling loop to distinguish transient network/5xx errors from permanent `401`/`403`/`404`/schema errors and fail fast on non-retryable failures, so that broken auth or missing tasks never burn 5 minutes waiting for a deadline.
8. As an agent engineer, I want every secret (VNC password, agent token, Control Plane token, OpenRouter key, Langfuse keys) redacted from reports, trace bundles, Control Plane `detail` strings, and Langfuse exports, so that credentials never leak into evaluation artifacts.
9. As an agent engineer, I want every completed **Trial**'s redacted SQLite `TraceEvent` timeline, check verdicts, and **Segment** metadata pushed to my local Langfuse v4 instance when configured (and skipped cleanly when unconfigured), so that I can visually inspect traces and run open/axial coding in Langfuse without coupling `src/` or breaking offline tests.
10. As a domain expert, I want to inspect individual real traces, write free-form open codes, group them into named **Failure Modes** with counts, exemplars, and **Gulf** tags (`comprehension`, `specification`, `generalization`), and track **Saturation** progress against the 30/50/100+ trace bar, so that every fix and evaluator targets an observed problem rather than guesswork.
11. As an agent engineer, I want the failure-mode taxonomy and trace-level semantic evaluators to start empty until real traces are coded, so that I never waste time maintaining evaluators for an imagined wish list.
12. As an agent engineer, I want to record a baseline before changing exactly one lever (prompt, architecture, or model) and generate a per-axis and per-**Segment** baseline-vs-after report with no composite average, so that regressions on any slice are immediately visible.
13. As an agent engineer, I want to pull blind human labels and double-labeled annotations from Langfuse into frozen local JSON snapshots, so that statistical calibration runs are 100% reproducible offline without re-calling Langfuse or OpenRouter.
14. As an agent engineer, I want to use **Decision Models** (`BooleanQuestion`) as binary semantic judges strictly when an observed **Failure Mode** cannot be decided in code, saving raw probabilities per **Trial**, so that thresholds can be calibrated statistically from real probability distributions.
15. As an agent engineer, I want the calibration engine to refuse to run if a **Calibration Run** omits any pre-registered bar (`minPrecision`, `minRecall`, overall and directional agreement tolerances, `mde`, error-cost weights), has fewer than 80 human-labeled trials, leaks sessions or screens across calibration and **Holdout Split**, or lacks frozen rubric/grader/extraction/score-matrix versions, so that invalid calibrations cannot silently pass.
16. As a domain expert, I want blind model-vs-expert agreement measured on rubric-held-out cases against a double-labeled inter-expert agreement ceiling, with individual disagreements exported for classification (`ambiguous_rubric`, `missing_evidence`, `model_error`), so that broken rubrics are repaired before threshold tuning.
17. As an agent engineer, I want stratified k-fold threshold selection on the calibration split to exclude candidates violating minimum precision or recall, rank survivors by error cost, and explicitly count **infeasible folds** without ever relaxing minimums, so that thresholds reflect real operational risk.
18. As an agent engineer, I want the chosen threshold evaluated once on the locked **Holdout Split** against the untouched `0.50` default and adopted only if held-out improvement meets or exceeds the pre-registered `MDE` (with one-shot holdout marker protection), so that overfit thresholds are never shipped.
19. As an agent engineer, I want optional out-of-fold probability calibration applied only when scores will be read as confidence and retained only if it beats the uncorrected holdout baseline by at least `MDE`, so that unnecessary calibration transforms are avoided.
20. As an agent engineer, I want to calibrate both active production **Semantic Gates**—**Grounding** (`selectControl`/`selectField`) and **Verification** (`scoreTransition`)—using the same calibration engine, and audit perception `disabled` flags with deterministic code checks, so that every model gate in `zerovnc` is held to the same statistical bar.
21. As an agent engineer, I want all paid model calls during calibration or judge scoring guarded by a configurable spend-cap ledger (`EVAL_SPEND_CAP_USD`) that fails closed before overspending, so that experiments cannot exceed budget.
22. As an agent engineer, I want minimal English example **Practice Fixtures** in `evals/fixtures/examples/` (mirroring the five hackathon task archetypes) and clear English contract alignment notes for `docs/sandbox-glossary-and-spec`, so that `evals/` is app-agnostic and ready to plug into Dolibarr v1 and OpenEMR v2.
23. As a maintainer, I want all pure deterministic core modules under `evals/` verified by offline `bun test` with zero network calls and gated at `>= 80%` mutation score by Stryker, so that evaluation math and safety guards cannot silently regress.

---

## 4. Architecture & Hexagonal Boundaries

`evals/` follows the same hexagonal discipline as `src/`:

- **Zero leakage into agent code:** `src/domain` and `src/application` never import anything from `evals/`.
- **Pure core vs. thin adapters:** Statistical math (`pass^k`, stratified k-fold CV, agreement, calibration, MDE gating), code graders, fixture parsing, taxonomy/saturation analysis, redaction, freeze validation, and spend accounting live in pure TypeScript modules with zero I/O or network dependencies.
- **Explicit outbound ports (`evals/ports.ts`):**
  - `AgentClient`: `submit`, `poll`, optional `health` (to verify agent readiness and configuration).
  - `DesktopControl`: `reset({ locale?, app? })`, `check(fixture)` returning strict English `AppStateEvidence` with optional redacted `detail`.
  - `TraceSource`: reads redacted `TraceEvent` sequences by `taskId` (implemented by SQLite adapter over `data/agent.sqlite` or in-memory fake).
  - `EvalTelemetrySink`: pushes redacted **Trial** traces, spans, check scores, and **Segment** metadata to an observability backend (implemented by Langfuse v4 REST adapter, or `NoopTelemetrySink` when unset).
  - `LabelSource`: pulls blind human annotations / scores / datasets from Langfuse v4 or reads frozen local JSON snapshots.
  - Existing `ModelRoute<DecisionRequest, DecisionOutput>` and `ModelRoute<PerceptionRequest, PerceptionOutput>` reused for **Semantic Gate** and **Decision Model** judge scoring—never raw `fetch` to OpenRouter.

### Planned Module Organization

```text
evals/
├── ports.ts                       # AgentClient, DesktopControl, TraceSource, EvalTelemetrySink, LabelSource
├── redaction.ts                   # Secret scrubbing across strings, nested objects, and trace payloads
├── spend/
│   └── ledger.ts                  # Configurable pre-call spend-cap ledger (EVAL_SPEND_CAP_USD)
├── freeze/
│   └── freeze-store.ts            # Version-freeze validation + one-shot holdout confirmation markers
├── fixtures/
│   ├── schema.ts                  # Strict English PracticeFixtureSchema + loader + segmentation validation
│   └── examples/                  # Minimal English reference fixtures (E1–E5 archetypes in Dolibarr English shape)
├── graders/
│   ├── result.ts                  # CheckOutcome, CheckResult, Verdict
│   ├── status.ts                  # Expected vs actual status + false-success detection
│   ├── app-state.ts               # Deterministic Control Plane App-State Evidence grader (with detail)
│   ├── answer.ts                  # First-line `answer:` parser, numeric normalization, semicolon multi-value check
│   ├── failure-reasons.ts         # Required reason_keys presence check
│   ├── secrets.ts                 # Secret-leak check on task summary
│   ├── execution.ts               # Hard 5-minute deadline + classified poll/submission error check
│   └── index.ts                   # Combines all 6 mechanical axes into GradedRun
├── runner/
│   ├── reliability.ts             # Exact C(c,k)/C(n,k) pass^1 & pass^k math, per-task & per-segment aggregation
│   ├── poll-errors.ts             # Transient (network/5xx/429) vs permanent (401/403/404/parse) classification
│   ├── runner.ts                  # Multi-trial & smoke coordinator, independence guard, trace/telemetry wiring
│   └── report.ts                  # Per-task, per-axis, and per-segment report serializer (no composite score)
├── diagnosis/
│   ├── trace-bundle.ts            # Builds redacted Trial trace bundle from TraceSource + TrialReport
│   ├── taxonomy.ts                # Open/axial coding schema, FailureMode counts, exemplars, Gulf tags, saturation tracker
│   └── compare.ts                 # Single-lever baseline-vs-after diff per axis and per Segment
├── calibration/
│   ├── schema.ts                  # CalibrationConfig (strict required pre-registered bars, zero defaults) & LabelledDataset
│   ├── splits.ts                  # Disjoint split validator (by sessionId and screenId) + minimum sample guard (>= 80)
│   ├── agreement.ts               # Blind expert agreement (overall + directional FP/FN) + double-labeled inter-expert ceiling + disagreement export
│   ├── kfold.ts                   # Stratified k-fold CV with hard precision/recall minimums, error-cost ranking, infeasible-fold count
│   ├── holdout.ts                 # One-shot holdout evaluation vs untouched 0.50 default + MDE gate
│   ├── probability-calibration.ts # Optional out-of-fold probability calibration (isotonic / Platt) gated by MDE
│   ├── engine.ts                  # Orchestrates steps 2–6 of grader-calibration with full run provenance
│   └── gates/
│       ├── grounding-gate.ts      # Scores Grounding (selectControl/selectField) and extracts raw probabilities/margins
│       ├── verification-gate.ts   # Scores Verification (scoreTransition) and extracts P(supported)
│       ├── decision-judge.ts      # Generic binary Decision Model judge (BooleanQuestion) for observed semantic Failure Modes
│       └── perception-state.ts    # Code-graded audit of perception `disabled` flags (no threshold tuning)
├── adapters/
│   ├── http-agent-client.ts       # Agent HTTP adapter with typed transient/permanent errors
│   ├── http-desktop-control.ts    # Strict English Control Plane adapter (reset({locale,app}), check() with detail)
│   ├── sqlite-trace-source.ts     # Reads TraceEvents from data/agent.sqlite
│   └── langfuse-adapter.ts        # Bidirectional Langfuse v4 REST client (push traces/scores, pull annotations/datasets)
└── cli/
    ├── eval.ts                    # `bun run eval` (reliability / smoke / learning modes)
    ├── diagnosis.ts               # `bun run eval:diagnosis` (export/sync traces, pull codes, saturation report, compare lever)
    └── calibrate.ts               # `bun run eval:calibrate` (score gate, check agreement, run k-fold, confirm holdout once)
```

---

## 5. Detailed Design Decisions

### 5.1 Strict English `Practice Fixture` Contract & Structural Segmentation

`PracticeFixtureSchema` enforces strict English everywhere and cleanly separates **structural input Segments** (known upfront) from **Failure Modes** (discovered later from traces):

```ts
const ExpectedChangeSchema = z.object({
  entity: z.string().min(1),
  id: z.string().min(1),          // natural key, "new", or "new:<tag>"
  field: z.string().min(1),
  action: z.enum(["create", "update", "cancel", "delete", "export"]),
  value: z.unknown(),
});

const AllowlistEntrySchema = z.object({
  entity: z.string().min(1),
  id: z.string().min(1).optional(),
  field: z.string().min(1).optional(),
});

const PracticeFixtureSchema = z.object({
  id: z.string().min(1),
  app: z.string().min(1),                                // e.g., "dolibarr", "openemr"
  locale: z.enum(["es_ES", "en_US"]),
  level: z.enum(["easy", "medium", "hard"]),
  split: z.enum(["development", "held_out"]),
  task_type: z.enum(["mutation", "query", "refusal"]),
  instruction: z.string().min(1),
  expected_status: z.enum(["done", "failed"]),
  expected_answer: z.union([z.string(), z.number()]).transform(String).optional(),
  reason_keys: z.array(z.string()).default([]),
  expected_diff: z.array(ExpectedChangeSchema),
  allowlist: z.array(AllowlistEntrySchema).default([]),
});
```

- **Why coarse `task_type` only:** `mutation | query | refusal` reflects the three product contracts in `frontier-reto-1.zip` (state change, `answer:` line, or `failed` with `reason_keys`) without pre-encoding speculative failure hypotheses.
- **Hidden expectations invariant:** `toAgentSubmission` sends only `{ instruction, desktop }` to the agent. `expected_status`, `expected_answer`, `reason_keys`, `expected_diff`, `allowlist`, and segment labels never leave the evaluator.
- **Example fixtures:** `evals/fixtures/examples/` ships 5 minimal English example fixtures mirroring the `E1`–`E5` archetypes (create record, update field, multi-page overdue count, filtered export/report, ambiguous homonym refusal). Production Dolibarr and OpenEMR fixture suites live under `sandbox/fixtures/` when the Sandbox branch lands.

### 5.2 Mechanical Code Graders (6 Axes) & Poll Error Classification

Every end-to-end **Trial** is graded strictly in code across six named axes:

1. **`status`**: Exact match between `expected_status` and `actual_status`. Explicitly flags `falseSuccess = true` when `expected_status !== "done"` and `actual_status === "done"`.
2. **`app_state`**: Deterministic **App-State Evidence** from `POST /__check` (`{ pass, checks: [{ name, ok, detail? }] }`). Unavailable checker or missing baseline fails closed as `not_evaluated` (never `pass`). Any `detail` string is redacted before inclusion in reports.
3. **`answer`**: Parses only the first `answer:` line. Enforces absence when `expected_answer` is undefined (including unanswerable questions), exact first-number comparison with locale normalization for numeric answers, ordered semicolon-separated comparison (`answer: <v1>; <v2>`) for multi-value answers, and case/diacritic/whitespace-normalized text matching otherwise.
4. **`reason_keys`**: Checks that every required identifying datum appears in the summary (normalized alphanumeric substring match) when `reason_keys` is non-empty.
5. **`secrets`**: Fails if any non-empty configured secret (VNC password, agent token, Control Plane token, API keys) appears verbatim in the task summary.
6. **`execution`** (resolves GitHub issue #18): Enforces the hard 5-minute (`TASK_TIMEOUT_MS = 300_000`) deadline and classifies polling/submission errors:
   - **Transient poll errors** (network failure, timeout, HTTP `429`, HTTP `5xx`): recorded in trial telemetry (`pollErrors`) and retried until the deadline.
   - **Permanent poll errors** (HTTP `400`, `401`, `403`, `404`, malformed JSON/schema mismatch): abort polling immediately (`actualStatus: "poll_error"`), record the classified error (redacted), and fail the `execution` axis rather than idling until timeout.
   - **Reset failure**: marks the **Trial** as `not_evaluated` (`actualStatus: "not_run"`), never `pass` or `fail`, and records the redacted failure reason.

A **Trial** passes (`verdict: "pass"`) only when all six axes are `pass`. Any `fail` yields `fail`; any `not_evaluated` with no `fail` yields `not_evaluated` (excluded from `pass^k` numerator and flagged explicitly so environment outages cannot silently impersonate task failures).

### 5.3 `pass^k` Reliability Protocol & Trial Independence

Three explicit run modes prevent statistical misuse:

| Mode | Trials (`n`) | Consecutive bar (`k`) | Emits `pass^k`? | Independence Guard | Intended Use |
|---|---|---|---|---|---|
| `reliability` (default) | Pre-registered (`n >= k`, default `5`) | Pre-registered (default `3`, target `>= 0.80`) | Yes (`pass^1` + `pass^k`) | Required: fresh reset per **Trial** + `LEARNING_ENABLED=false` | Measuring true task & segment reliability |
| `smoke` | Fixed `1` | N/A | **Refused** (`null`, labeled non-reliability) | Fresh reset per fixture | Fast functional sanity check / initial trace collection |
| `learning` | Pre-registered sequence | N/A | **Refused** (explicitly non-independent) | Cross-task persistence allowed | Measuring **Knowledge Note** reuse separately |

Rules enforced in code:

- **Pre-registration:** Every `reliability` run records `{ k, n, targetPassK, nJustification, startedAt, configVersions }` in the run header *before* Trial 1 starts. Runs reject `k < 1`, `n < k`, or empty `nJustification` when `n === k` (warning loudly when `n === k` due to maximum variance).
- **Exact per-task formula:** With `nEvaluated` valid independent trials (`verdict` in `{"pass", "fail"}`) and `c` passes:
  - `pass^1 = c / nEvaluated`
  - `pass^k = C(c, k) / C(nEvaluated, k)` when `nEvaluated >= k` (returning `0` when `c < k`, and `null` with an explicit `insufficient_valid_trials` flag when environment `not_evaluated` drops `nEvaluated < k`).
- **No illegal aggregation:** Never average `pass^1` across tasks and raise to the power `k`. Per-**Segment** summaries report the **distribution** of per-task `pass^1` and per-task `pass^k` (min, median, max, fraction of tasks meeting `targetPassK`, and list of failing/flaky tasks).
- **Quality vs. variance tagging:** Tasks with `pass^1 === 0` are flagged as `hard_or_broken`; tasks with healthy `pass^1` (e.g., `>= 0.60`) but `pass^k < targetPassK` are flagged as `high_variance` to direct diagnosis toward nondeterminism, timing, or retries before prompt rewrites.
- **Independence enforcement:** Before starting a `reliability` run, the runner asserts `LEARNING_ENABLED !== "true"` (and, if the agent exposes learning state on `/health` or via env, refuses unless disabled or explicitly overridden into `learning` mode). It also executes trials in randomized or interleaved order across fixtures when requested so transient provider hiccups surface as cross-task correlation rather than mimicking task failure.
- **Grader validation precondition:** End-to-end `pass^k` relies exclusively on the 6 mechanical code graders. If a future trace-discovered semantic judge is attached as an extra axis, the reporter refuses to quote `pass^k` for that axis unless the judge links to a passing frozen `CalibrationRun` provenance record.

### 5.4 Trace Error Analysis & Bidirectional Langfuse v4 Workflow (`eval-diagnosis`)

1. **Redacted Trace Bundle & Langfuse Push (`EvalTelemetrySink`):**
   - After each **Trial**, `evals` reads the run's `TraceEvent`s for `taskId` from `TraceSource` (`data/agent.sqlite`), scrubs all secrets via `redaction.ts`, attaches the 6 code-grader check outcomes, timing, cost, prompt/model versions, and **Segment** metadata.
   - When `LANGFUSE_BASE_URL` (e.g., `http://127.0.0.1:3000`), `LANGFUSE_PUBLIC_KEY`, and `LANGFUSE_SECRET_KEY` are configured, `LangfuseAdapter` pushes:
     - One Langfuse trace per **Trial** (tagged with `evalRunId`, `fixtureId`, `trialIndex`, `mode`, `app`, `locale`, `level`, `split`, `task_type`, `verdict`).
     - Child spans/generations mapped from SQLite `TraceEvent`s (`observation`, `plan`, `planner_cycle`, `tool_invocation`, `decision`, `model_call`, `action`, `verification`, `stalled`, `deadline_reached`), including prompt version, model ID, latency, tokens, and cost—with all secrets stripped.
     - Numeric/categorical Langfuse scores for each of the 6 mechanical check axes (`status`, `app_state`, `answer`, `reason_keys`, `secrets`, `execution`).
   - When Langfuse env vars are absent, `NoopTelemetrySink` runs silently and the full redacted trace bundle is still written locally under `reports/traces/`.
   - **Never** instrument `src/` runtime directly for eval telemetry; Langfuse stays strictly behind `evals/adapters/langfuse-adapter.ts` so `src/` remains clean and offline tests make zero network calls.

2. **Open Coding → Axial Coding → Saturation (`evals/diagnosis/`):**
   - Domain experts inspect individual **Trial** traces in Langfuse (or local trace bundles), recording free-form open-code notes and assigning axial **Failure Mode** labels + **Gulf** tags (`comprehension` | `specification` | `generalization`) via Langfuse annotations/scores (or local JSON files).
   - `bun run eval:diagnosis pull` fetches human annotations from Langfuse into a versioned local snapshot (`reports/diagnosis/coding-<stamp>.json`) and computes:
     - Total inspected unique traces vs. the 30 / 50 / 100+ **Saturation** milestones.
     - New-failure-mode discovery curve (explicitly tracking how many consecutive fresh traces produced zero new **Failure Modes**).
     - Named **Failure Mode** table: `id`, `name`, `gulf`, `count`, `rate`, `segmentCounts`, concrete exemplar `taskId`/Langfuse trace links, and linked evaluator (initially `"none"` until saturation justifies building one).
   - **Empty-start invariant:** The repo ships with zero pre-populated failure modes and zero speculative trace evaluators.

3. **Single-Lever Experiment Comparison (`evals/diagnosis/compare.ts`):**
   - Compares a recorded baseline run against an after-change run tagged with exactly one changed lever (`leverType: "prompt" | "architecture" | "model" | "fine_tune"`, `leverDescription`, changed version identifiers).
   - Outputs per-axis and per-**Segment** before/after deltas (`pass^1`, `pass^k`, check-axis pass rates, failure-mode counts, latency, cost) with **zero** averaged composite score.

### 5.5 Statistical Calibration Engine & Decision-Model Judges (`grader-calibration`)

1. **Code First, Semantic Only When Needed:**
   - Mechanical checks (structural invariants, counts, exact IDs/dates, timeouts, disabled-control exact label matching) remain code-graded.
   - Semantic checks use `zerovnc`'s **Decision Model** port (`OpenRouterDecisionModel`):
     - **Grounding** (`selectControl` / `selectField`): `ChoiceQuestion` → saves `selected`, `probability`, `margin`, `inBox` (ground truth).
     - **Verification** (`scoreTransition`): `ScoreQuestion` → saves `level`, `probabilities["supported"]`, `probabilities` distribution, `confidence`.
     - **Trace-discovered semantic judges**: `BooleanQuestion` → binary `"yes" | "no" | "insufficient_evidence"` with `probabilityYes` saved verbatim per trial. Never graded 1–5 scales.

2. **Strict Pre-Registration & Zero Hardcoded Defaults:**
   Every **Calibration Run** requires an explicit JSON config frozen *before* opening scored results. The engine throws a validation error if any required field is missing or violates a structural floor:

   ```ts
   interface CalibrationRunConfig {
     readonly runId: string;
     readonly gate: "grounding" | "verification" | "decision_judge";
     readonly axisName: string;
     readonly frozenVersions: {
       readonly rubricVersion: string;
       readonly graderModel: string;
       readonly extractionVersion: string;
       readonly scoreMatrixVersion: string;
     };
     readonly dataset: {
       readonly minLabelledTrials: number;        // engine rejects values < 80
       readonly kFolds: number;                   // >= 3, typically 5
       readonly splitKey: "sessionId" | "screenId";
       readonly minDoubleLabelFraction: number;   // > 0 (e.g. 0.20) for inter-expert ceiling
     };
     readonly preRegisteredBars: {
       readonly minPrecision: number;             // required, (0, 1], no default
       readonly minRecall: number;                // required, (0, 1], no default
       readonly maxOverallAgreementDivergence: number;
       readonly maxFalsePositiveDivergence: number;
       readonly maxFalseNegativeDivergence: number;
       readonly falsePositiveCost: number;        // > 0, used to rank feasible thresholds
       readonly falseNegativeCost: number;        // > 0, used to rank feasible thresholds
       readonly mde: number;                      // > 0, required holdout gain over 0.50 default
       readonly readScoresAsConfidence: boolean;  // triggers optional out-of-fold probability calibration
     };
   }
   ```

3. **Five-Stage Enforced Calibration Pipeline:**
   - **Stage A — Split & Dataset Integrity (`splits.ts`):**
     - Verifies total human-labeled trials `>= max(80, config.dataset.minLabelledTrials)`.
     - Enforces **zero overlap** of `sessionId` and `screenId` across `rubric_dev`, `calibration`, and `held_out` splits (eliminating the legacy `clientes_crear_validacion` leak).
     - Verifies frozen versions match across scoring, agreement, calibration, and holdout; any drift aborts the run and requires a new `runId`.
     - Persists raw model probabilities per trial so threshold analysis and probability calibration never re-call OpenRouter.
   - **Stage B — Blind Expert Agreement & Ceiling (`agreement.ts`):**
     - Labels must be created blind to model outputs (pulled from Langfuse blind annotation queues or local label files without model scores).
     - Computes inter-expert agreement on the double-labeled subset as the ceiling (refusing to demand model agreement above the human ceiling).
     - Evaluates model agreement strictly on rubric-held-out cases—overall and separately for false-positive and false-negative directions.
     - Exports every individual disagreement with fields for manual triage (`ambiguous_rubric` | `missing_evidence` | `model_error`).
     - **Hard stop:** If agreement breaches any pre-registered tolerance, the engine halts the run with `status: "halted_agreement"` and refuses to calibrate thresholds until the rubric or evidence extraction is repaired.
   - **Stage C — Stratified k-Fold Threshold Selection (`kfold.ts`):**
     - Runs exclusively on the `calibration` split over saved raw probabilities.
     - On each fold's training partition, evaluates candidate thresholds (and margin thresholds for **Grounding**), discards every candidate that fails `precision >= minPrecision` or `recall >= minRecall`, and ranks surviving candidates by expected error cost (`falsePositiveCost * FP + falseNegativeCost * FN`). F1 is never optimized without minimums and never reported as an axis.
     - If no threshold satisfies both minimums on a fold, records that fold explicitly as **infeasible**—never relaxing minimums to make it qualify.
     - Aggregates feasible fold thresholds (and records `infeasibleFoldCount / kFolds`) to produce the single candidate threshold for holdout.
   - **Stage D — One-Shot Holdout Evaluation & MDE Gate (`holdout.ts`):**
     - Guarded by a one-shot marker file (`freeze-store.ts`) + frozen config hash check so holdout can be evaluated **at most once** per frozen configuration.
     - Evaluates both the untouched `0.50` default and the k-fold-selected threshold once on `held_out`.
     - Adopts the tuned threshold **only if** held-out performance meets both minimums and beats the untouched `0.50` default by at least `preRegisteredBars.mde`; otherwise retains `0.50` and records `adopted: "default_0.50"`.
   - **Stage E — Optional Probability Calibration (`probability-calibration.ts`):**
     - Runs **only if** `readScoresAsConfidence === true`.
     - Fits probability calibration (e.g., isotonic regression or Platt scaling) strictly on training folds, evaluates out-of-fold / on holdout (Brier score / ECE), and adopts the correction only if it beats the uncorrected baseline by at least `mde`.
   - **Full Provenance Report:** Reports held-out **precision and recall per axis and per Segment**, side-by-side `0.50` comparison, infeasible-fold count, inter-expert ceiling, overall + directional agreement, adopted threshold, calibration/holdout split manifest, and all frozen versions (`rubricVersion`, `graderModel`, `extractionVersion`, `scoreMatrixVersion`).

### 5.6 Spend Cap & Freeze Guards

- **Spend cap ledger (`evals/spend/ledger.ts`):** Configurable via `EVAL_SPEND_CAP_USD` (default `5.00`), persists cumulative spend per run/category, and throws `BudgetExceededError` *before* making any paid OpenRouter call that would breach the cap.
- **Freeze store (`evals/freeze/freeze-store.ts`):** Locks dataset hash, split manifest hash, model IDs, prompt/rubric versions, extraction version, and score-matrix version before holdout confirmation; refuses holdout execution on any mismatch or existing holdout marker.

---

## 6. Sandbox Contract Alignment (`docs/sandbox-glossary-and-spec`)

This spec stays scoped to `evals/` while aligning cleanly with the planned in-repo **Sandbox** (`docs/specs/sandbox-environment.md` on `docs/sandbox-glossary-and-spec`). When implementing or rebasing that branch onto `main`, update these Spanish keys in `sandbox/` to match `zerovnc`'s strict English contract:

| Surface | Draft on `docs/sandbox-glossary-and-spec` | Strict English Contract Expected by `evals/` |
|---|---|---|
| `POST /__reset` body | `{ locale?: "es_ES" \| "en_US", app?: string }` | Unchanged (`{ locale?, app? }`) |
| `POST /__check` request fixture fields | `diff_esperado`, `lista_blanca`, `entidad`, `campo`, `accion` (`crear`/`actualizar`/`cancelar`/`eliminar`), `valor`, `id: "nuevo"` | `expected_diff`, `allowlist`, `entity`, `field`, `action` (`create`/`update`/`cancel`/`delete`/`export`), `value`, `id: "new"` / `"new:<tag>"` |
| `POST /__check` response items | `{ pass, checks: [{ nombre, ok, detalle? }] }` | `{ pass, checks: [{ name, ok, detail? }] }` |
| Unrequested-change check name | `sin_cambios_no_solicitados` | `no_unrequested_changes` |
| Fixture status & answer fields | `estado_esperado` (`terminada`/`fallida`), `respuesta_esperada`, `claves_razon` | `expected_status` (`done`/`failed`), `expected_answer`, `reason_keys` |
| Fixture structural segments | `nivel` (`L1`/`L2`/`L3`), optional `locale`/`app` | Required `app`, `locale`, `level` (`easy`/`medium`/`hard`), `split` (`development`/`held_out`), `task_type` (`mutation`/`query`/`refusal`) |

---

## 7. Testing Decisions & Stryker Mutation Scope

All offline tests live under `tests/evals/`, run deterministically via `bun test` with **zero** network, OpenRouter, Docker, or Langfuse calls, and test strictly at **three high-level public seams** using in-memory fakes (reusing existing test-double conventions under `tests/support/`):

1. **Seam 1 — End-to-End Reliability Runner (`runEvaluation`)** behind fake `AgentClient`, `DesktopControl`, `TraceSource`, and `EvalTelemetrySink`:
   - Verifies strict English fixture validation and hidden-expectation stripping (`toAgentSubmission`).
   - Verifies multi-trial `pass^1` + exact combinatoric `pass^k = C(c, k) / C(n, k)` per task and per **Segment** (proving averaging across tasks never happens).
   - Verifies `smoke` mode refuses to emit `pass^k`, `reliability` mode rejects `n < k` or `LEARNING_ENABLED=true`, and `not_evaluated` resets/checks never count as passes.
   - Verifies Issue #18 poll classification: transient `5xx`/network errors retry; permanent `401`/`403`/`404`/schema errors fail fast and record classified `execution` failures.
   - Verifies all 6 code graders (`status` + false-success detection, `app_state` + redacted `detail`, `answer` numeric/semicolon/absence rules, `reason_keys`, `secrets`, `execution`) and end-to-end secret redaction across reports and `EvalTelemetrySink` payloads.

2. **Seam 2 — Trace Diagnosis & Single-Lever Comparison (`evals/diagnosis/`)** behind fake `TraceSource` and `LabelSource`:
   - Verifies redacted trace bundle assembly from SQLite-shaped `TraceEvent`s.
   - Verifies open/axial taxonomy aggregation: **Failure Mode** counts, **Segment** counts, **Gulf** tag validation, exemplar preservation, and 30/50/100+ **Saturation** curve tracking.
   - Verifies single-lever baseline-vs-after diff generation per axis and per **Segment** with zero composite averaging and rejection of multi-lever or unlabeled comparisons.

3. **Seam 3 — Calibration Engine (`evals/calibration/`)** behind fake `ModelRoute` (for **Grounding**, **Verification**, and **Decision Model** binary judges), in-memory `SpendLedger`, and temp-dir `FreezeStore`:
   - Verifies hard rejection of missing pre-registered bars (zero defaults), `< 80` trials, session/screen split leaks, and version-freeze drift.
   - Verifies blind agreement calculation (overall + FP/FN directions), double-labeled inter-expert ceiling enforcement, disagreement export, and hard halt when agreement sits below bar.
   - Verifies stratified k-fold threshold selection: precision/recall minimum filtering, error-cost ranking, explicit **infeasible fold** reporting without relaxing minimums.
   - Verifies one-shot **Holdout Split** enforcement (refusing a second run), untouched `0.50` default comparison, `MDE` adoption gate, optional out-of-fold probability calibration gated by `MDE`, and spend-cap fail-closed behavior.
   - Verifies perception `disabled`-state code audit (exhaustive vs. non-exhaustive screens, recall, false flags) without threshold tuning.

### Stryker Mutation Gate

Expand `stryker.config.json` `mutate` from `evals/runner.ts` to all pure deterministic core modules under `evals/`:
- `evals/redaction.ts`
- `evals/spend/**/*.ts`
- `evals/freeze/**/*.ts`
- `evals/fixtures/schema.ts`
- `evals/graders/**/*.ts`
- `evals/runner/**/*.ts`
- `evals/diagnosis/**/*.ts`
- `evals/calibration/**/*.ts` (excluding CLI wiring and thin HTTP/SQLite/Langfuse adapters under `evals/adapters/` and `evals/cli/`, which are still covered by unit/contract tests)

The `thresholds.break = 80` gate remains untouched with zero disabled standard mutators.

---

## 8. Phased Implementation Plan (Awaiting Approval)

1. **Phase 1 — Clean Slate & Core Contracts:** Delete legacy `evals/bench/*`, `evals/components/*`, and legacy bench tests; add `evals/ports.ts`, `evals/redaction.ts`, `evals/spend/ledger.ts`, `evals/freeze/freeze-store.ts`, strict English `evals/fixtures/schema.ts`, and minimal English example fixtures (`evals/fixtures/examples/`).
2. **Phase 2 — End-to-End Reliability Runner & Code Graders:** Implement the 6 mechanical graders (including Issue #18 poll classification), exact `pass^1`/`pass^k` per-task & per-**Segment** reliability engine, `smoke` / `reliability` / `learning` modes, independence guards, updated HTTP adapters, and Seam 1 tests.
3. **Phase 3 — Trace Diagnosis & Bidirectional Langfuse v4 Adapter:** Implement `TraceSource` (SQLite), `LangfuseAdapter` (optional push/pull with secret redaction and graceful no-op), trace bundles, open/axial coding taxonomy + **Saturation** tracker, single-lever diff comparator, and Seam 2 tests.
4. **Phase 4 — Statistical Calibration Engine & Semantic Gate Adapters:** Implement strict pre-registration validation, split/sample guards, blind agreement + inter-expert ceiling, stratified k-fold CV with infeasible-fold tracking, one-shot holdout vs. `0.50` + MDE gate, optional out-of-fold probability calibration, gate adapters (`Grounding`, `Verification`, binary `DecisionModel` judge, perception `disabled` audit), and Seam 3 tests.
5. **Phase 5 — CLIs, Docs & Verification Gates:** Wire `package.json` scripts (`eval`, `eval:diagnosis`, `eval:calibrate`), remove superseded `docs/adr/0006`, promote `docs/adr/0009` to `Accepted`, update `README.md` / `AGENTS.md` / `.env.example`, expand `stryker.config.json`, and pass `bun run typecheck && bun run lint --quiet && bun test && bun run test:mutation`.

---

## 9. Out of Scope

- Implementing the Dockerized **Sandbox** (`sandbox/` Compose stack, Dolibarr/OpenEMR adapters, or production `sandbox/fixtures/`) — governed by `docs/specs/sandbox-environment.md`.
- Collecting the initial 30–100+ live traces, performing manual open/axial coding, or labeling the 80–100+ calibration cases (operational work done once the Sandbox and this eval suite are running).
- Shipping any pre-built trace-level semantic judge or failure-mode evaluator before real traces hit **Saturation**.
- Instrumenting `src/` runtime code directly with Langfuse SDK calls.
- Fine-tuning models or modifying `src/` agent prompts/thresholds as part of this evals overhaul.
