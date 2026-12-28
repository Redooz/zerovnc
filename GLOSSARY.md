# zerovnc

Domain vocabulary for **zerovnc**, an autonomous agent that operates API-less desktop business applications through visual perception and remote pointer/keyboard control, together with its self-hosted evaluation environment.

## Language

### Agent and Execution

**Task**:
A natural-language instruction assigned to the agent along with access to a single **Desktop**, progressing from `in_progress` to terminal `done` or `failed` within a hard **Deadline**.
_Avoid_: Job, request, prompt

**Deadline**:
The fixed wall-clock expiration time (`TASK_TIMEOUT_MS`) beyond which no new action, input release, or planner request may run.
_Avoid_: Soft timeout, budget guess

**Desktop**:
The remote graphical workspace and its displayed business application operated exclusively through screen captures and pointer or keyboard input.
_Avoid_: Machine, VM, display, container

**Desktop Lease**:
Exclusive FIFO-ordered permission granting one **Task** access to a **Desktop** key; expires cleanly if the **Deadline** passes while queued.
_Avoid_: Lock file, mutex, session token

**Screenshot**:
An immutable raw RGBA snapshot captured from the **Desktop** framebuffer with dimensions, capture timestamp, and frame revision.
_Avoid_: Observation, image blob

**Observation**:
A fresh **Screenshot** paired with the structured inventory of visible **Elements**, labels, values, disabled flags, and relationships extracted from it.
_Avoid_: Screenshot, frame, DOM

**Element**:
A single perceived UI item inside an **Observation**, identified by an observation-scoped ID, kind, label, bounding box, value state, and visibility/disabled flags.
_Avoid_: Node, widget, DOM node

**Control**:
An actionable visible **Element** (such as a button, link, tab, menu item, icon button, checkbox, or dropdown) targeted by `click_control`.
_Avoid_: Button, widget, selector

**Field**:
An editable visible **Element** (text field, date field, dropdown, or checkbox) targeted by `replace_field`.
_Avoid_: Input box, textbox, parameter

**Record**:
A visible `table_row` **Element** matched unambiguously by whole-word identity via `select_record`.
_Avoid_: Row object, entity, entry

**Grounding**:
The binding of an intended action to one unambiguous visible **Element** inside the current **Observation**, refusing to guess when evidence is weak or duplicated.
_Avoid_: Element lookup, click targeting

**Plan**:
The declared goal, optional steps, and screen-observable completion conditions recorded via `set_plan` before finishing a **Task**.
_Avoid_: Checklist, scratchpad, prompt

**Verification**:
Current on-screen evidence evaluated after the final input showing whether every completion condition in the **Plan** is `supported`, required before a **Task** may finish as `done`.
_Avoid_: Model claim, self-report

**Abstention**:
An intentional refusal by **Grounding** or perception to pick a target because no candidate fits, multiple candidates tie, probability/margin falls short, or evidence is insufficient.
_Avoid_: Crash, error, timeout

**Refusal**:
A guarded tool outcome (`status: "refused"`) declining to send desktop input due to stale observation, tight **Deadline**, disabled target, **Abstention**, or unsupported key.
_Avoid_: Failure, exception, crash

**Blocker**:
A terminal condition reported via `report_blocker` when a **Task** cannot be completed safely because a target is missing, ambiguous, disabled, or contradictory.
_Avoid_: Crash, error, abstention

**Knowledge Note**:
An advisory record of UI target labels saved from a verified `done` **Task** for a hashed app key and starting screen shape, containing no record values or secrets and re-checked against a fresh **Observation** before reuse.
_Avoid_: Macro, script, memory, cache

**Task Summary**:
The human-readable final report of a **Task**, written in English, carrying any requested `answer:` line or failure reasons with all secrets removed.
_Avoid_: Log, trace, transcript

**Cycle**:
One observe (if stale) → render state → planner turn → tool execution → end-of-turn verification iteration inside the agent loop.
_Avoid_: Step, tick, retry

### Evaluation and Sandbox

**Sandbox**:
The self-hosted evaluation environment comprising a **Target App**, its **Desktop**, and its **Control Plane**, strictly isolated from the agent under test.
_Avoid_: Staging, mock server, test harness

**Target App**:
The real business application operated by the agent inside the **Sandbox** to exercise realistic workflows, tables, dialogs, and disabled controls.
_Avoid_: Backend, ERP, website, system

**Control Plane**:
The evaluation service inside the **Sandbox** that restores the **Target App** to a clean **Baseline**, confirms the **Readiness Gate**, and produces **App-State Evidence** after a **Task** finishes.
_Avoid_: Reset script, admin API, harness server

**Baseline**:
The canonical seeded dataset and application configuration loaded into the **Target App** at the start of every evaluation run, with dates anchored relative to the current day.
_Avoid_: Seed file, fixture DB, dump

**Baseline Snapshot**:
The captured state of all **Tracked Tables** recorded immediately after a reset and persisted so the **Control Plane** can diff live mutations against it without guessing.
_Avoid_: Backup, checkpoint, live state

**Readiness Gate**:
The ordered set of live checks confirming the **Target App** responds, the **Desktop** accepts remote display connections, and the initial screen has settled before a reset succeeds.
_Avoid_: Boot delay, sleep, healthcheck

**Practice Fixture**:
An evaluator-owned **Task** definition pairing an instruction sent to the agent with hidden expectations—status, answer, failure reasons, **Expected Diff**, and **Allowlist**—that never reach the agent.
_Avoid_: Test case, prompt file, eval script

**Expected Diff**:
The exact set of business record changes a **Practice Fixture** requires between the **Baseline Snapshot** and the post-run state of the **Target App**.
_Avoid_: Assertion, target state

**Allowlist**:
The explicit set of permitted cascading business changes outside the **Expected Diff** that do not count as unrequested side effects during grading.
_Avoid_: Ignore list, audit mask

**Tracked Table**:
A business entity dataset whose rows and columns are captured in the **Baseline Snapshot** and compared against live state to verify **Expected Diff** and detect unrequested edits.
_Avoid_: Schema, database

**Audit Noise**:
Automatic bookkeeping metadata generated by a **Target App** during normal use or login that carries no business effect and is unconditionally excluded from **Tracked Table** diffs.
_Avoid_: Allowlist, junk data

**App-State Evidence**:
The deterministic pass/fail verdict per state check returned by the **Control Plane** after comparing live **Tracked Tables** against the **Baseline Snapshot**, or an explicit unavailable marker when no check could run.
_Avoid_: DB dump, diff log, summary check

**Trial**:
One clean, independent end-to-end execution of a **Practice Fixture** against a freshly reset **Sandbox**, graded into per-axis verdicts and linked to its recorded execution trace.
_Avoid_: Attempt, run, sample

**Reliability Profile**:
The pre-registered consecutive-success bar (`k`), total **Trial** count (`n`), and target `pass^k` threshold fixed before running an evaluation suite under strict **Trial** independence.
_Avoid_: Retry count, benchmark config, pass threshold

**Segment**:
A declared structural slice of **Practice Fixtures**—such as **Target App**, locale, difficulty level, split, or coarse task type—along which `pass^1`, `pass^k`, and grader metrics are reported separately without averaging across slices.
_Avoid_: Bucket, tag, category

**Failure Mode**:
A named, recurring defect observed directly during expert review of real **Trial** traces, backed by counts, concrete exemplars, and a **Gulf** tag rather than upfront speculation.
_Avoid_: Bug guess, hypothesis, check

**Gulf**:
The root-cause class assigned to an observed **Failure Mode**: `comprehension` (unknown failure behavior), `specification` (ambiguous or incomplete instructions), or `generalization` (distribution or architecture gap).
_Avoid_: Severity, priority, layer

**Saturation**:
The state reached during trace error analysis when inspecting fresh **Trial** traces stops producing new **Failure Mode**s.
_Avoid_: Coverage, sample size

**Semantic Gate**:
A model-backed judgment—such as **Grounding**, **Verification**, or a binary semantic judge for an observed **Failure Mode**—whose decision threshold requires blind human agreement and formal calibration before its verdicts are trusted.
_Avoid_: Heuristic, prompt check, LLM score

**Calibration Run**:
A version-frozen statistical evaluation of a **Semantic Gate** against blind expert labels across session-disjoint splits, enforcing pre-registered agreement, precision, recall, and minimum-detectable-effect bars before adopting a threshold.
_Avoid_: Grid search, threshold sweep, tuning run

**Holdout Split**:
A locked partition of sessions, screens, or **Target Apps** never used during prompt authoring, rubric writing, or threshold selection, evaluated once to confirm generalization.
_Avoid_: Test set, validation set, dev set
