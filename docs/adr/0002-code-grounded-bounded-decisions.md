# 0002. Code-Grounded Bounded Decisions

## Status

Accepted

## Context

Vision and decision models can invent coordinates, miscount records, duplicate IDs, or pick ambiguously between identical controls.

## Decision

Models propose semantic choices over observed evidence; code performs all geometry, counting, validation, and abstention enforcement.

- Observation elements require unique IDs (every duplicate is dropped), in-bounds boxes for visible elements, and surviving endpoints for relations (`labels`, `header_of`). Unreadable values are recorded as `"unknown"`, never guessed.
- Choice questions cap at `MAX_CHOICE_CANDIDATES = 40` and validate probability sums within `PROBABILITY_SUM_TOLERANCE = 0.01`.
- Duplicate visible candidates sharing the same kind and non-empty normalized label trigger `ambiguous_duplicate` abstention rather than guessing.
- Text decision requests omit coordinates; direct-image grounding draws numbered boxes and maps the chosen number back in code.
- `matchUniqueRecord` counts exact whole-word row matches in code; date arithmetic never runs in a model.
- Prompt files (`perception.v5.md`, `decision.v1.md`, `planner.v4.md`) and `DESKTOP_TOOLS_VERSION` (`desktop-tools.v2`) are explicitly versioned and recorded per trace event.

## Consequences

- Models never emit raw click coordinates, fabricated values, or unverified counts.
- Duplicate controls fail safe instead of mutating the wrong record.
- Perception prompt version bumps automatically invalidate cached perception entries (`DESKTOP_TOOLS_VERSION` is recorded in traces, not hashed into the perception frame cache).
