import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

const NonEmptyStringSchema = z.string().trim().min(1);
const StringMapSchema = z.record(z.string(), z.string());

const FrozenConfigSchema = z.object({
  version: NonEmptyStringSchema,
  frozenAt: NonEmptyStringSchema,
  datasetHash: NonEmptyStringSchema,
  splitManifestHash: NonEmptyStringSchema,
  models: StringMapSchema,
  prompts: StringMapSchema,
  rubricVersion: NonEmptyStringSchema,
  extractionVersion: NonEmptyStringSchema,
  scoreMatrixVersion: NonEmptyStringSchema,
});

const HoldoutMarkerSchema = z.object({
  configHash: NonEmptyStringSchema,
  recordedAt: NonEmptyStringSchema,
  runId: NonEmptyStringSchema,
});

export interface FrozenConfig {
  readonly version: string;
  readonly frozenAt: string;
  readonly datasetHash: string;
  readonly splitManifestHash: string;
  readonly models: Readonly<Record<string, string>>;
  readonly prompts: Readonly<Record<string, string>>;
  readonly rubricVersion: string;
  readonly extractionVersion: string;
  readonly scoreMatrixVersion: string;
}

export interface CurrentSetup {
  readonly datasetHash: string;
  readonly splitManifestHash: string;
  readonly models: Readonly<Record<string, string>>;
  readonly prompts: Readonly<Record<string, string>>;
  readonly rubricVersion: string;
  readonly extractionVersion: string;
  readonly scoreMatrixVersion: string;
}

export interface HoldoutMarker {
  readonly configHash: string;
  readonly recordedAt: string;
  readonly runId: string;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    sorted[key] = canonicalize(record[key]);
  }
  return sorted;
}

export function hashCanonical(value: unknown): string {
  const serialized = JSON.stringify(canonicalize(value));
  return createHash("sha256").update(serialized).digest("hex");
}

export function createFrozen(
  setup: CurrentSetup,
  options: { readonly version: string; readonly frozenAt: string },
): FrozenConfig {
  const parsed = FrozenConfigSchema.parse({
    version: options.version,
    frozenAt: options.frozenAt,
    datasetHash: setup.datasetHash,
    splitManifestHash: setup.splitManifestHash,
    models: { ...setup.models },
    prompts: { ...setup.prompts },
    rubricVersion: setup.rubricVersion,
    extractionVersion: setup.extractionVersion,
    scoreMatrixVersion: setup.scoreMatrixVersion,
  });
  return {
    ...parsed,
    models: { ...parsed.models },
    prompts: { ...parsed.prompts },
  };
}

function diffRecord(
  label: string,
  expected: Readonly<Record<string, string>>,
  actual: Readonly<Record<string, string>>,
): string[] {
  const problems: string[] = [];
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const key of [...keys].sort()) {
    const before = expected[key];
    const after = actual[key];
    if (before !== after) {
      problems.push(`${label} ${key} changed: ${before ?? "unset"} -> ${after ?? "unset"}`);
    }
  }
  return problems;
}

export function frozenMismatches(frozen: FrozenConfig, current: CurrentSetup): string[] {
  const problems: string[] = [];
  const scalarFields: readonly (keyof Pick<
    CurrentSetup,
    "datasetHash" | "splitManifestHash" | "rubricVersion" | "extractionVersion" | "scoreMatrixVersion"
  >)[] = ["datasetHash", "splitManifestHash", "rubricVersion", "extractionVersion", "scoreMatrixVersion"];

  for (const field of scalarFields) {
    if (frozen[field] !== current[field]) {
      problems.push(`${field} changed: ${frozen[field]} -> ${current[field]}`);
    }
  }
  problems.push(...diffRecord("model", frozen.models, current.models));
  problems.push(...diffRecord("prompt", frozen.prompts, current.prompts));
  return problems;
}

export function loadFrozen(path: string): FrozenConfig {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  return FrozenConfigSchema.parse(raw);
}

export function saveFrozen(path: string, frozen: FrozenConfig): void {
  const parsed = FrozenConfigSchema.parse(frozen);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(parsed, null, 2));
}

export function assertHoldoutAllowed(markerPath: string): void {
  if (existsSync(markerPath)) {
    throw new Error(`holdout split was already confirmed (${markerPath}); do not rerun or tune on it`);
  }
}

export function recordHoldoutRun(markerPath: string, marker: HoldoutMarker): void {
  const parsed = HoldoutMarkerSchema.parse(marker);
  mkdirSync(dirname(markerPath), { recursive: true });
  try {
    writeFileSync(markerPath, JSON.stringify(parsed, null, 2), { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`holdout split was already confirmed (${markerPath}); refusing to overwrite marker`);
    }
    throw err;
  }
}
