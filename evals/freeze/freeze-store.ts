import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

const NonEmptyStringSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value, "must not have leading or trailing whitespace");
const StringMapSchema = z.record(NonEmptyStringSchema, NonEmptyStringSchema);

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

function serializeObject(value: object, seen: WeakSet<object>): string {
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) {
      items.push(canonicalSerialize(value[i], seen));
    }
    return `A:[${items.join(",")}]`;
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      throw new TypeError("Cannot canonically hash invalid Date");
    }
    return `D:${JSON.stringify(value.toISOString())}`;
  }
  if (value instanceof RegExp) {
    return `R:${JSON.stringify(value.source)}:${JSON.stringify(value.flags)}`;
  }
  if (value instanceof Set) {
    const items = [...value].map((item) => canonicalSerialize(item, seen)).sort();
    return `T:[${items.join(",")}]`;
  }
  if (value instanceof Map) {
    const entries = [...value.entries()]
      .map(([k, v]) => `${canonicalSerialize(k, seen)}=>${canonicalSerialize(v, seen)}`)
      .sort();
    return `M:[${entries.join(",")}]`;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(`Cannot canonically hash non-plain object: ${value.constructor?.name ?? "unknown"}`);
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalSerialize(record[key], seen)}`);
  return `O:{${entries.join(",")}}`;
}

function canonicalSerialize(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "B:true" : "B:false";
    case "string":
      return `S:${JSON.stringify(value)}`;
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`Cannot canonically hash non-finite number: ${String(value)}`);
      }
      return `N:${JSON.stringify(value)}`;
    case "object":
      break;
    default:
      throw new TypeError(`Cannot canonically hash value of type ${typeof value}`);
  }

  if (seen.has(value)) {
    throw new TypeError("Cannot canonically hash circular reference");
  }
  seen.add(value);
  try {
    return serializeObject(value, seen);
  } finally {
    seen.delete(value);
  }
}

export function hashCanonical(value: unknown): string {
  const serialized = canonicalSerialize(value, new WeakSet<object>());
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
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(parsed, null, 2));
    try {
      linkSync(tmp, path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`frozen config already exists (${path}); refusing to overwrite`);
      }
      throw err;
    }
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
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
