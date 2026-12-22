# 0008. Stryker Mutation Testing Setup

## Status

Accepted

## Context

High line coverage alone did not catch tautological assertions, unexercised failure resets, or dead guards across `src/` and `evals/runner.ts`. We needed an automated mutation-testing gate running natively against the Bun test suite (`bun test`, pinned to Bun 1.5.0).

## Decision

Use `@stryker-mutator/core@10.2.0` with `@hughescr/stryker-bun-runner@1.8.3` and pin `typescript@6.0.3` in `devDependencies`, enforcing `thresholds: { high: 90, low: 80, break: 80 }` with `coverageAnalysis: "perTest"` and zero disabled standard mutators.

- **Scope:** Mutate `src/domain`, `src/application`, `src/adapters`, `src/bootstrap/{config,models,bounded}.ts`, and `evals/runner.ts`, excluding composition roots, CLI entrypoints, pure-type modules (`src/domain/execution/types.ts`, type-only `src/application/ports/*.ts` while keeping `model-call-error.ts`), and trivial wrappers (`src/adapters/outbound/system/*.ts`).
- **Runner trade-off:** `@hughescr/stryker-bun-runner` provides `perTest` coverage analysis and fast incremental reruns (~20–35 s on warm cache) via `bun test`, but requires `typescript@6.0.3` rather than TypeScript 7 (`tsgo`/native preview) or the slower `command` runner (which reruns the full suite per mutant without coverage mapping).
- **Hygiene:** Root-anchor `ignorePatterns` (`/.env*`, `/docs`, `/reports`, `/data`, `/artifacts`, `/diagnostics`, `/design`, `/evals/bench/dataset`, `*.sqlite`, `*.sqlite-*`, `*.db`) so secrets and runtime state are never copied into `.stryker-tmp/`, and set `bun.timeout: 30000` comfortably above the offline test suite runtime (~3.6 s).
- **Enforcement:** Run `bun run test:mutation` (or `bun run test:mutation:incremental` during development) locally; no GitHub Actions workflows are added. Never lower the 80% break threshold to mask test gaps.

## Consequences

- Test regressions and dead/untested guards surface objectively through mutation score (`>= 80%` required to exit 0).
- Developer `typecheck` uses `bun check` and `lint` uses `bun lint`, while Stryker's AST mutator uses pinned `typescript@6.0.3`.
- Equivalent mutants that cannot be killed must be documented with `file:line` and rationale rather than silenced by weakening the gate.
