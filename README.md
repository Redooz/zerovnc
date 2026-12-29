# zerovnc

An agent that operates API-less business apps the way a new employee would: it looks at the screen over VNC/RFB, figures out where things are, does the task, and checks the result. No per-app setup, no recorded macros, no API access — only what is visible on screen.

## What it can do

- Takes a task in natural language: create or update records, answer filtered counting questions, run exports.
- Reads any screen like it is new: a perception model turns a capture into controls, labels, values, bounding boxes, and disabled-state flags; a separate decision model answers narrow grounding questions ("which button saves this?") with a confidence level, and abstains when unsure.
- Acts only through guarded application tools (`observe_screen`, `click_control`, `select_record`, `replace_field`, `scroll_screen`, `press_key`, `verify_result`). Code, not the model, enforces frame freshness, unambiguous targets, disabled controls, the task deadline, and input serialization.
- Reports success only from verified on-screen evidence; refuses ambiguous or impossible tasks with reasons; makes only the requested changes; never leaks secrets in its summaries.
- Handles the real-world quirks: clicks held at least 100 ms, captures taken after the repaint window, select-all before replacing text, and dates from the app's displayed clock.

## Demos

Real runs, one screenshot per agent step:

<p align="center"><img src="docs/demos/demo-count-overdue.gif" width="640" alt="Agent counting a client's overdue invoices in SIGECOM"></p>
<p align="center"><sub>Counts a client's overdue invoices by filtering by client and status, then paging the whole result (SIGECOM, the training app). Done in 2 min 19 s.</sub></p>

<p align="center"><img src="docs/demos/demo-update-patient.gif" width="640" alt="Agent updating a patient record in Clínica Los Cerezos"></p>
<p align="center"><sub>Updates one field of a patient record and verifies the saved value (Clínica Los Cerezos — an app the agent had never seen). Done in 1 min 46 s.</sub></p>

<p align="center"><img src="docs/demos/demo-cancel-appointment.gif" width="640" alt="Agent cancelling an appointment in Clínica Los Cerezos"></p>
<p align="center"><sub>Cancels an appointment through a confirmation dialog and picks the reason (Clínica Los Cerezos). Done in 2 min 14 s.</sub></p>

## How it is built

- Bun + TypeScript in strict hexagonal layers: `src/domain` (invariants) → `src/application` (agent loop, tools, grounding, perception, ports) → `src/adapters` (HTTP, SQLite, RFB/VNC, OpenRouter, Pi) → `src/bootstrap` (composition root and HTTP server). Domain and application code import no adapter types.
- A custom RFB/VNC client (Raw + CopyRect by default) with bounded shutdown and deadline-capped release.
- One loop, one source of truth: models propose targets, tools dispose, and only the loop sets `done` or `failed` — always from current verification evidence, never from the planner's claim of success.
- Models are called through OpenRouter only (perception + the Decisions API). Prompts are versioned files, model IDs are configuration, and thresholds are per model. Counting and date arithmetic happen in code, not in the model.
- Every run is traced: SQLite events plus PNG screenshots under `artifacts/`, with a timeline CLI and secret redaction in storage and summaries.
- Verified learning: after a task finishes, the agent saves the UI targets it used, keyed to the app and starting screen. It rechecks them against the screen before reuse, keeps out record data and secrets, and discards stale notes.

## Verification & reliability

- End-to-end trials are code-graded across six mechanical axes (`status`, `app_state`, `answer`, `reason_keys`, `secrets`, `execution`) with pre-registered `pass^k` reliability profiles and strict trial independence (`LEARNING_ENABLED=false`).
- Trace-driven diagnosis exports redacted trial traces to Langfuse v4 (when configured) and supports offline open/axial coding, saturation tracking, and single-lever comparisons.
- Semantic gates (`grounding`, `verification`, and binary decision-model judges) use an offline statistical calibration engine enforcing pre-registered precision/recall minimums, disjoint splits, inter-expert ceilings, stratified k-fold CV, and one-shot holdout evaluation.
- Offline tests run deterministically with zero network calls and are gated at >= 80% mutation score via Stryker.

## Repo layout

```
src/            domain / application / adapters / bootstrap as above
docs/adr/       architecture decision records (0001–0005, 0008–0009)
docs/demos/     recordings of real task runs
evals/          code-graded pass^k runner, trace diagnosis (Langfuse v4 adapter),
                statistical calibration engine, and CLIs (eval, eval:diagnosis, eval:calibrate)
tests/          offline test suite
Dockerfile      deployment container, secrets via .env, never in the image
compose.yaml    one-command deployment
```

## Quickstart

```bash
bun install
bun run typecheck && bun run lint --quiet && bun test
bun run test:mutation              # full gate (break threshold: 80%)
bun run test:mutation:incremental  # fast warm-cache reruns
bun run test:mutation -- --mutate 'src/domain/**/*.ts'

# Evaluation harness (requires .env targets; calibration runs fully offline)
bun run eval -- --mode smoke
bun run eval:diagnosis report --snapshot ./reports/diagnosis/coding.json
bun run eval:calibrate --config ./config.json --dataset ./dataset.json --marker ./marker.json

cp .env.example .env   # fill in tokens and model IDs
docker compose up --build
```
