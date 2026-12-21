# 0004. Perception, Grounding, and Decision Contracts

## Status

Accepted

## Context

Vision and decision models can misread values, invent coordinates, duplicate IDs, or abstain inconsistently. The system needs hard, code-enforced evidence contracts between perception, grounding, and action so the model chooses among observed candidates while code performs exact geometry, counting, and validation.

## Decision

1. **Observation evidence contract:**
   - Element IDs are scoped to a single observation.
   - Every visible element's bounding box must lie fully inside the screenshot; off-screen (scrolled) elements may lie outside.
   - Elements whose IDs appear more than once are ambiguous and *every* copy is rejected.
   - Relations (`labels`, `header_of`) are kept only when both endpoint elements survived filtering.
   - `disabled` is kept only when `true`; `false` and absent mean the same thing.
   - Unreadable element values are represented as `"unknown"`, never guessed.
   - Malformed top-level envelopes fail the entire perception reply; individual invalid elements are dropped, counted in `rejectedElements`, and summarized in `rejections`.
   - `observationIssues` reports every problem found at once rather than stopping at the first error.
2. **Perception schema and limits:**
   - `perception.v5.md` uses a compact element form (`i`, `l`, `k`, `b`, `v`, `s`, `d`, `h`) with defaults omitted. `expandCompactElement` returns unrecognized shapes unchanged so `v3`/`v4` payloads still map through the same schema checks.
   - `PERCEPTION_MAX_TOKENS = 8_000` accommodates large tables. A reply that hits the token limit (`finish_reason: "length"`) is rejected as truncated rather than parsed from cut-off JSON.
   - `stripJsonFence` removes only an enclosing Markdown JSON fence.
3. **Bounded grounding and abstention:**
   - Code resolves coordinates, counts whole-word record matches (`matchUniqueRecord`), and checks date arithmetic—never the model.
   - Choice questions cap at `MAX_CHOICE_CANDIDATES = 40`; larger candidate sets abstain.
   - Text decision state deliberately omits coordinates so the decision model reasons over semantic evidence and captions (`describeInContext`).
   - Direct-image grounding draws numbered boxes (`n1`, `n2`, ...) in observation order; the model selects a number and code maps it back to the element.
   - Duplicate twin guard: if a different visible candidate shares the same kind and non-empty normalized label, grounding refuses instead of guessing (applies to both text and numbered-image paths).
   - Two abstention modes exist on `ChoiceQuestion`:
     - `"option"` (default): includes explicit `"none"` and `"insufficient_evidence"` options.
     - `"threshold"`: omits abstention options when the model abstains too readily; code abstains if the top probability is below `threshold` or the lead over the runner-up (`margin`) is below `minMargin` (catching near-ties between duplicates).
   - `v1` and `v2` question templates differ only in option wording (full description vs concise label and plainer abstention label); both retain `insufficient_evidence`.
   - `ScoreQuestion` probabilities are keyed by stringified level index in wire order; boolean questions are sent as a choice over `yes` / `no` / `insufficient_evidence`.
   - `PROBABILITY_SUM_TOLERANCE = 0.01` absorbs rounding errors in provider probability distributions.
   - Only `SUPPORTED_KEYS` may be sent to the desktop; unrecognized chords are refused before reaching the session.
4. **Prompt and tool versioning:**
   - Prompt files (`perception.v*.md`, `decision.v1.md`, `planner.v3.md`) declare their version on the first line. The version is recorded on every trace event and keys the perception cache.
   - `DESKTOP_TOOLS_VERSION` covers model-facing tool names and descriptions; `ToolSet.version` concatenates every tool version and is recorded once per task.

## Consequences

- Models never generate raw click coordinates, record counts, or fabricated values.
- Ambiguous duplicate controls fail safe rather than clicking the wrong record.
- Prompt and tool changes are traceable and invalidate perception caches automatically.
