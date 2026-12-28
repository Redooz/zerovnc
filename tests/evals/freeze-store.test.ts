import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  test("rejects empty or whitespace-only version strings and hashes", () => {
    const setup = sampleSetup();
    expect(() => createFrozen(setup, { version: " ", frozenAt: "2026-12-28T12:00:00.000Z" })).toThrow();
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
        { ...setup, rubricVersion: "" },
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
  });

  test("reports every changed, removed, and added field", () => {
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
    expect(problems).toContain("datasetHash changed: ds-hash-1 -> ds-hash-2");
    expect(problems).toContain("splitManifestHash changed: split-hash-1 -> split-hash-2");
    expect(problems).toContain("rubricVersion changed: rubric.v1 -> rubric.v2");
    expect(problems).toContain("extractionVersion changed: extract.v1 -> extract.v2");
    expect(problems).toContain("scoreMatrixVersion changed: matrix.v1 -> matrix.v2");
    expect(problems).toContain("model decision changed: model-a -> model-x");
    expect(problems).toContain("model verifier changed: model-b -> unset");
    expect(problems).toContain("model judge changed: unset -> model-new");
    expect(problems).toContain("prompt grounding changed: v3 -> v4");
    expect(problems).toContain("prompt verification changed: v2 -> unset");
    expect(problems).toContain("prompt extra changed: unset -> v1");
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

  test("recordHoldoutRun rejects empty marker fields", () => {
    const markerPath = join(makeTempDir(), "marker.json");
    expect(() => recordHoldoutRun(markerPath, { configHash: "", recordedAt: "t", runId: "r" })).toThrow();
    expect(() => recordHoldoutRun(markerPath, { configHash: "h", recordedAt: " ", runId: "r" })).toThrow();
    expect(() => recordHoldoutRun(markerPath, { configHash: "h", recordedAt: "t", runId: "" })).toThrow();
  });
});
