import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addSpend,
  assertCanSpend,
  BudgetExceededError,
  DEFAULT_SPEND_CAP_USD,
  emptyLedger,
  loadLedger,
  remainingUsd,
  resolveSpendCapUsd,
  saveLedger,
} from "../../evals/spend/ledger.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zerovnc-ledger-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("resolveSpendCapUsd", () => {
  test("returns default cap of 5 USD when unset or empty", () => {
    expect(DEFAULT_SPEND_CAP_USD).toBe(5);
    expect(resolveSpendCapUsd({})).toBe(5);
    expect(resolveSpendCapUsd({ EVAL_SPEND_CAP_USD: "" })).toBe(5);
  });

  test("parses positive finite numbers", () => {
    expect(resolveSpendCapUsd({ EVAL_SPEND_CAP_USD: "12.5" })).toBe(12.5);
    expect(resolveSpendCapUsd({ EVAL_SPEND_CAP_USD: "0.25" })).toBe(0.25);
  });

  test("rejects non-positive, non-finite, whitespace, and malformed values", () => {
    for (const raw of ["0", "-1", "NaN", "Infinity", "-Infinity", "5usd", "   "]) {
      expect(() => resolveSpendCapUsd({ EVAL_SPEND_CAP_USD: raw })).toThrow();
    }
  });
});

describe("ledger operations", () => {
  test("fresh ledger starts at zero spend with no legacy carryover", () => {
    const ledger = emptyLedger();
    expect(ledger).toEqual({ capUsd: 5, spentUsd: 0, runs: [] });
    expect(remainingUsd(ledger)).toBe(5);

    const custom = emptyLedger(2.5);
    expect(custom).toEqual({ capUsd: 2.5, spentUsd: 0, runs: [] });
  });

  test("emptyLedger rejects non-positive or non-finite caps", () => {
    for (const cap of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => emptyLedger(cap)).toThrow();
    }
  });

  test("assertCanSpend allows spend up to remaining and throws BudgetExceededError above it", () => {
    const ledger = addSpend(emptyLedger(1), {
      at: "2026-12-28T00:00:00.000Z",
      runId: "run-1",
      category: "calibration",
      costUsd: 0.4,
    });
    expect(() => assertCanSpend(ledger, 0)).not.toThrow();
    expect(() => assertCanSpend(ledger, 0.6)).not.toThrow();

    try {
      assertCanSpend(ledger, 0.61);
      expect.unreachable("should have thrown BudgetExceededError");
    } catch (err) {
      expect(err).toBeInstanceOf(BudgetExceededError);
      const budgetErr = err as BudgetExceededError;
      expect(budgetErr.remainingUsd).toBeCloseTo(0.6, 10);
      expect(budgetErr.neededUsd).toBeCloseTo(0.61, 10);
      expect(budgetErr.name).toBe("BudgetExceededError");
    }
  });

  test("assertCanSpend rejects negative and non-finite estimates", () => {
    const ledger = emptyLedger(5);
    for (const estimate of [-0.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => assertCanSpend(ledger, estimate)).toThrow();
    }
  });

  test("addSpend appends entry immutably, copies entry defensively, and rejects negative or non-finite costUsd", () => {
    const initial = emptyLedger(5);
    const entry = {
      at: "2026-12-28T00:00:00.000Z",
      runId: "run-1",
      category: "judge",
      costUsd: 0.15,
    };
    const updated = addSpend(initial, entry);
    entry.runId = "mutated";
    entry.costUsd = 999;

    expect(initial.spentUsd).toBe(0);
    expect(initial.runs).toEqual([]);
    expect(updated.spentUsd).toBeCloseTo(0.15, 10);
    expect(updated.runs).toEqual([
      { at: "2026-12-28T00:00:00.000Z", runId: "run-1", category: "judge", costUsd: 0.15 },
    ]);

    const zeroCost = addSpend(updated, {
      at: "2026-12-28T00:01:00.000Z",
      runId: "run-1",
      category: "judge",
      costUsd: 0,
    });
    expect(zeroCost.runs).toHaveLength(2);

    for (const costUsd of [-0.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        addSpend(initial, { at: "2026-12-28T00:00:00.000Z", runId: "r", category: "c", costUsd }),
      ).toThrow();
    }
  });
});

describe("ledger persistence", () => {
  test("loadLedger returns fresh ledger with provided cap when file does not exist", () => {
    const path = join(makeTempDir(), "missing", "ledger.json");
    expect(loadLedger(path, 3)).toEqual({ capUsd: 3, spentUsd: 0, runs: [] });
  });

  test("saveLedger creates parent directories and round-trips through loadLedger", () => {
    const path = join(makeTempDir(), "nested", "ledger.json");
    const state = addSpend(emptyLedger(10), {
      at: "2026-12-28T10:00:00.000Z",
      runId: "cal-1",
      category: "grounding",
      costUsd: 1.25,
    });
    saveLedger(path, state);
    expect(loadLedger(path)).toEqual(state);
  });

  test("loadLedger validates capUsd unconditionally and overrides stored cap on existing files", () => {
    const path = join(makeTempDir(), "ledger.json");
    const state = addSpend(emptyLedger(10), {
      at: "2026-12-28T10:00:00.000Z",
      runId: "cal-1",
      category: "grounding",
      costUsd: 1.25,
    });
    saveLedger(path, state);

    expect(loadLedger(path, 3)).toEqual({ ...state, capUsd: 3 });
    expect(loadLedger(path, 25)).toEqual({ ...state, capUsd: 25 });
    expect(loadLedger(path)).toEqual(state);

    for (const invalidCap of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => loadLedger(path, invalidCap)).toThrow();
    }
  });

  test("loadLedger rejects ledger where spentUsd is below sum of runs", () => {
    const dir = makeTempDir();
    const tampered = join(dir, "tampered.json");
    writeFileSync(
      tampered,
      JSON.stringify({
        capUsd: 5,
        spentUsd: 0.5,
        runs: [
          { at: "t1", runId: "r1", category: "c", costUsd: 0.4 },
          { at: "t2", runId: "r2", category: "c", costUsd: 0.2 },
        ],
      }),
    );
    expect(() => loadLedger(tampered)).toThrow(/integrity/);

    const rounded = join(dir, "rounded.json");
    writeFileSync(
      rounded,
      JSON.stringify({
        capUsd: 5,
        spentUsd: 0.3,
        runs: [
          { at: "t1", runId: "r1", category: "c", costUsd: 0.1 },
          { at: "t2", runId: "r2", category: "c", costUsd: 0.2 },
        ],
      }),
    );
    expect(loadLedger(rounded).spentUsd).toBe(0.3);
  });

  test("saveLedger validates schema and integrity and cleans up temp file on write failure", () => {
    const dir = makeTempDir();
    const path = join(dir, "ledger.json");
    expect(() => saveLedger(path, { capUsd: 0, spentUsd: 0, runs: [] })).toThrow();
    expect(() =>
      saveLedger(path, {
        capUsd: 5,
        spentUsd: 0,
        runs: [{ at: "t", runId: "r", category: "c", costUsd: 1 }],
      }),
    ).toThrow(/integrity/);

    const targetDir = join(dir, "dir-target");
    writeFileSync(targetDir, "placeholder");
    const nestedUnderFile = join(targetDir, "ledger.json");
    expect(() => saveLedger(nestedUnderFile, emptyLedger(5))).toThrow();

    const dirAsTarget = join(dir, "as-dir");
    mkdirSync(dirAsTarget);
    expect(() => saveLedger(dirAsTarget, emptyLedger(5))).toThrow();
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("loadLedger rejects corrupted or invalid ledger files", () => {
    const dir = makeTempDir();
    const badJson = join(dir, "bad.json");
    writeFileSync(badJson, "{not json");
    expect(() => loadLedger(badJson)).toThrow();

    const negativeSpend = join(dir, "negative.json");
    writeFileSync(negativeSpend, JSON.stringify({ capUsd: 5, spentUsd: -1, runs: [] }));
    expect(() => loadLedger(negativeSpend)).toThrow();

    const badCap = join(dir, "bad-cap.json");
    writeFileSync(badCap, JSON.stringify({ capUsd: 0, spentUsd: 0, runs: [] }));
    expect(() => loadLedger(badCap)).toThrow();

    const badEntry = join(dir, "bad-entry.json");
    writeFileSync(
      badEntry,
      JSON.stringify({
        capUsd: 5,
        spentUsd: 0,
        runs: [{ at: "t", runId: "r", category: "c", costUsd: -0.5 }],
      }),
    );
    expect(() => loadLedger(badEntry)).toThrow();
  });
});
