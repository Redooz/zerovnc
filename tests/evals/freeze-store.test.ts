import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertHoldoutAllowed,
  createFrozen,
  type CurrentSetup,
  frozenMismatches,
  hashCanonical,
  loadFrozen,
  recordHoldoutRun,
  saveFrozen,
} from "../../evals/freeze/freeze-store.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zerovnc-freeze-"));
  tempDirs.push(dir);
  return dir;
}

function sampleSetup(): CurrentSetup {
  return {
    datasetHash: "ds-hash-1",
    splitManifestHash: "split-hash-1",
    models: { decision: "model-a", verifier: "model-b" },
    prompts: { grounding: "v3", verification: "v2" },
    rubricVersion: "rubric.v1",
    extractionVersion: "extract.v1",
    scoreMatrixVersion: "matrix.v1",
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("hashCanonical", () => {
  test("produces deterministic sha256 hex independent of object key order", () => {
    const h1 = hashCanonical({ b: 2, a: { y: 1, x: [1, 2] } });
    const h2 = hashCanonical({ a: { x: [1, 2], y: 1 }, b: 2 });
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
  });

  test("distinguishes different array order and different object values", () => {
    expect(hashCanonical([1, 2])).not.toBe(hashCanonical([2, 1]));
    expect(hashCanonical({ a: 1 })).not.toBe(hashCanonical({ a: 2 }));
    expect(hashCanonical({ a: { x: 1 } })).not.toBe(hashCanonical({ a: { x: 2 } }));
  });

  test("distinguishes types, special values, and __proto__ without collisions", () => {
    const date = new Date("2026-12-28T12:00:00.000Z");
    const hashes = new Set([
      hashCanonical(date),
      hashCanonical({ $type: "Date", iso: date.toISOString() }),
      hashCanonical(date.toISOString()),
      hashCanonical(/abc/gi),
      hashCanonical(/abc/g),
      hashCanonical(new RegExp("a/i")),
      hashCanonical(new RegExp("a", "i")),
      hashCanonical(new Set([1, 2])),
      hashCanonical([1, 2]),
      hashCanonical(new Map([["a", 1]])),
      hashCanonical({ a: 1 }),
      hashCanonical(JSON.parse('{"__proto__": 1}')),
      hashCanonical({}),
      hashCanonical(null),
      hashCanonical("null"),
      hashCanonical(1),
      hashCanonical("1"),
      hashCanonical(true),
      hashCanonical(false),
      hashCanonical("true"),
    ]);
    expect(hashes.size).toBe(20);

    expect(hashCanonical(new Set([1, 2]))).not.toBe(hashCanonical(new Set([1, 3])));
    expect(hashCanonical(new Map([["a", 1]]))).not.toBe(hashCanonical(new Map([["a", 2]])));
    expect(hashCanonical(new Map([["a", 1]]))).not.toBe(hashCanonical(new Map([["b", 1]])));
    expect(hashCanonical(new Set([1, 2]))).toBe(hashCanonical(new Set([2, 1])));
    expect(
      hashCanonical(
        new Map([
          ["b", 2],
          ["a", 1],
        ]),
      ),
    ).toBe(
      hashCanonical(
        new Map([
          ["a", 1],
          ["b", 2],
        ]),
      ),
    );
    expect(hashCanonical(Object.create(null))).toBe(hashCanonical({}));

    const shared = { k: 1 };
    expect(hashCanonical({ left: shared, right: shared })).toBe(hashCanonical({ left: { k: 1 }, right: { k: 1 } }));
  });

  test("rejects undefined, non-finite numbers, invalid Date, symbols, functions, bigints, non-plain objects, and cycles", () => {
    expect(() => hashCanonical(undefined)).toThrow(TypeError);
    expect(() => hashCanonical({ a: undefined })).toThrow(TypeError);
    expect(() => hashCanonical([undefined])).toThrow(TypeError);
    expect(() => hashCanonical(Number.NaN)).toThrow(TypeError);
    expect(() => hashCanonical(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(() => hashCanonical(Number.NEGATIVE_INFINITY)).toThrow(TypeError);
    expect(() => hashCanonical(new Date("invalid"))).toThrow(TypeError);
    expect(() => hashCanonical(Symbol("s"))).toThrow(TypeError);
    expect(() => hashCanonical(() => 1)).toThrow(TypeError);
    expect(() => hashCanonical(1n)).toThrow(TypeError);
    class Custom {
      a = 1;
    }
    expect(() => hashCanonical(new Custom())).toThrow(TypeError);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => hashCanonical(cyclic)).toThrow(/circular/i);
  });
});

describe("createFrozen and frozenMismatches", () => {
  test("locks all required fields and defensively copies models and prompts", () => {
    const setup = sampleSetup();
    const models = { ...setup.models };
    const prompts = { ...setup.prompts };
    const frozen = createFrozen(
      { ...setup, models, prompts },
      { version: "frozen.v2", frozenAt: "2026-12-28T12:00:00.000Z" },
    );

    models.decision = "mutated";
    prompts.grounding = "mutated";

    expect(frozen).toEqual({
      version: "frozen.v2",
      frozenAt: "2026-12-28T12:00:00.000Z",
      datasetHash: "ds-hash-1",
      splitManifestHash: "split-hash-1",
      models: { decision: "model-a", verifier: "model-b" },
      prompts: { grounding: "v3", verification: "v2" },
      rubricVersion: "rubric.v1",
      extractionVersion: "extract.v1",
      scoreMatrixVersion: "matrix.v1",
    });
    expect(frozenMismatches(frozen, sampleSetup())).toEqual([]);
  });

  test("rejects empty, whitespace-only, or leading/trailing whitespace fields including models and prompts", () => {
    const setup = sampleSetup();
    expect(() => createFrozen(setup, { version: " ", frozenAt: "2026-12-28T12:00:00.000Z" })).toThrow();
    expect(() => createFrozen(setup, { version: " frozen.v2", frozenAt: "2026-12-28T12:00:00.000Z" })).toThrow();
    expect(() => createFrozen(setup, { version: "frozen.v2 ", frozenAt: "2026-12-28T12:00:00.000Z" })).toThrow();
    expect(() => createFrozen(setup, { version: "frozen.v2", frozenAt: "" })).toThrow();
    expect(() =>
      createFrozen({ ...setup, datasetHash: "" }, { version: "frozen.v2", frozenAt: "2026-12-28T12:00:00.000Z" }),
    ).toThrow();
    expect(() =>
      createFrozen(
        { ...setup, splitManifestHash: "  " },
        { version: "frozen.v2", frozenAt: "2026-12-28T12:00:00.000Z" },
      ),
    ).toThrow();
    expect(() =>
      createFrozen(
        { ...setup, rubricVersion: "rubric.v1 " },
        { version: "frozen.v2", frozenAt: "2026-12-28T12:00:00.000Z" },
      ),
    ).toThrow();
    expect(() =>
      createFrozen(
        { ...setup, extractionVersion: "" },
        { version: "frozen.v2", frozenAt: "2026-12-28T12:00:00.000Z" },
      ),
    ).toThrow();
    expect(() =>
      createFrozen(
        { ...setup, scoreMatrixVersion: "" },
        { version: "frozen.v2", frozenAt: "2026-12-28T12:00:00.000Z" },
      ),
    ).toThrow();
    expect(() =>
      createFrozen(
        { ...setup, models: { "": "model-a" } },
        { version: "frozen.v2", frozenAt: "2026-12-28T12:00:00.000Z" },
      ),
    ).toThrow();
    expect(() =>
      createFrozen(
        { ...setup, models: { decision: " " } },
        { version: "frozen.v2", frozenAt: "2026-12-28T12:00:00.000Z" },
      ),
    ).toThrow();
    expect(() =>
      createFrozen(
        { ...setup, prompts: { " grounding": "v3" } },
        { version: "frozen.v2", frozenAt: "2026-12-28T12:00:00.000Z" },
      ),
    ).toThrow();
    expect(() =>
      createFrozen(
        { ...setup, prompts: { grounding: "v3 " } },
        { version: "frozen.v2", frozenAt: "2026-12-28T12:00:00.000Z" },
      ),
    ).toThrow();
  });

  test("reports every changed, removed, and added field in sorted key order", () => {
    const frozen = createFrozen(sampleSetup(), {
      version: "frozen.v2",
      frozenAt: "2026-12-28T12:00:00.000Z",
    });
    const drifted: CurrentSetup = {
      datasetHash: "ds-hash-2",
      splitManifestHash: "split-hash-2",
      models: { decision: "model-x", judge: "model-new" },
      prompts: { grounding: "v4", extra: "v1" },
      rubricVersion: "rubric.v2",
      extractionVersion: "extract.v2",
      scoreMatrixVersion: "matrix.v2",
    };

    const problems = frozenMismatches(frozen, drifted);
    expect(problems).toEqual([
      "datasetHash changed: ds-hash-1 -> ds-hash-2",
      "splitManifestHash changed: split-hash-1 -> split-hash-2",
      "rubricVersion changed: rubric.v1 -> rubric.v2",
      "extractionVersion changed: extract.v1 -> extract.v2",
      "scoreMatrixVersion changed: matrix.v1 -> matrix.v2",
      "model decision changed: model-a -> model-x",
      "model judge changed: unset -> model-new",
      "model verifier changed: model-b -> unset",
      "prompt extra changed: unset -> v1",
      "prompt grounding changed: v3 -> v4",
      "prompt verification changed: v2 -> unset",
    ]);
  });
});

describe("saveFrozen and loadFrozen", () => {
  test("creates parent directory and round-trips frozen config", () => {
    const path = join(makeTempDir(), "nested", "frozen.json");
    const frozen = createFrozen(sampleSetup(), {
      version: "frozen.v2",
      frozenAt: "2026-12-28T12:00:00.000Z",
    });
    saveFrozen(path, frozen);
    expect(loadFrozen(path)).toEqual(frozen);
  });

  test("saveFrozen refuses to overwrite an existing file and leaves no temp files", () => {
    const dir = makeTempDir();
    const path = join(dir, "frozen.json");
    const first = createFrozen(sampleSetup(), {
      version: "frozen.v1",
      frozenAt: "2026-12-28T12:00:00.000Z",
    });
    const second = createFrozen(sampleSetup(), {
      version: "frozen.v2",
      frozenAt: "2026-12-29T12:00:00.000Z",
    });

    saveFrozen(path, first);
    expect(() => saveFrozen(path, second)).toThrow(/refusing to overwrite/);
    expect(loadFrozen(path)).toEqual(first);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("loadFrozen rejects missing or invalid files", () => {
    const dir = makeTempDir();
    expect(() => loadFrozen(join(dir, "missing.json"))).toThrow();

    const invalid = join(dir, "invalid.json");
    writeFileSync(invalid, JSON.stringify({ version: "", frozenAt: "t" }));
    expect(() => loadFrozen(invalid)).toThrow();
  });
});

describe("holdout one-shot marker", () => {
  test("allows holdout initially, writes marker once, and blocks reruns", () => {
    const markerPath = join(makeTempDir(), "markers", "holdout.confirmed.json");
    expect(() => assertHoldoutAllowed(markerPath)).not.toThrow();

    const first = { configHash: "abc123", recordedAt: "2026-12-28T12:00:00.000Z", runId: "cal-1" };
    recordHoldoutRun(markerPath, first);

    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual(first);
    expect(() => assertHoldoutAllowed(markerPath)).toThrow(/already confirmed/);

    expect(() =>
      recordHoldoutRun(markerPath, { configHash: "other", recordedAt: "2026-12-29T00:00:00.000Z", runId: "cal-2" }),
    ).toThrow(/already confirmed/);
    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual(first);
  });

  test("recordHoldoutRun rethrows non-EEXIST filesystem errors", () => {
    const dir = join(makeTempDir(), "readonly");
    mkdirSync(dir);
    chmodSync(dir, 0o555);
    try {
      const markerPath = join(dir, "holdout.confirmed.json");
      expect(() =>
        recordHoldoutRun(markerPath, { configHash: "h", recordedAt: "t", runId: "r" }),
      ).toThrow(/EACCES|permission denied/i);
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  test("recordHoldoutRun rejects empty marker fields", () => {
    const markerPath = join(makeTempDir(), "marker.json");
    expect(() => recordHoldoutRun(markerPath, { configHash: "", recordedAt: "t", runId: "r" })).toThrow();
    expect(() => recordHoldoutRun(markerPath, { configHash: "h", recordedAt: " ", runId: "r" })).toThrow();
    expect(() => recordHoldoutRun(markerPath, { configHash: "h", recordedAt: "t", runId: "" })).toThrow();
  });
});
