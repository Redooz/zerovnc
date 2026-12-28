import type { HumanLabelRecord } from "../ports.ts";
import { VALID_GULF_TAGS } from "./types.ts";

interface BucketLabel {
  readonly label: HumanLabelRecord;
  readonly createdMs: number;
}

export interface TraceBucket {
  readonly traceId: string;
  earliestMs: number;
  readonly labels: HumanLabelRecord[];
  readonly modeIds: Set<string>;
}

export function normalizeModeId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length === 0) {
    throw new Error(`Invalid failure mode name "${name}"`);
  }
  return slug;
}

function normalizeLabel(label: HumanLabelRecord): BucketLabel {
  const traceId = label.traceId.trim();
  const annotatorId = label.annotatorId.trim();
  if (traceId.length === 0) throw new Error("Label traceId must be non-empty");
  if (annotatorId.length === 0) throw new Error("Label annotatorId must be non-empty");
  const createdMs = Date.parse(label.createdAt);
  if (!Number.isFinite(createdMs)) {
    throw new Error(`Label "${label.id}" has invalid createdAt timestamp "${label.createdAt}"`);
  }
  if (label.gulf !== undefined && !VALID_GULF_TAGS.has(label.gulf)) {
    throw new Error(`Label "${label.id}" has invalid gulf tag "${String(label.gulf)}"`);
  }
  const taskId = label.taskId?.trim();
  const { taskId: _ignored, ...rest } = label;
  return {
    createdMs,
    label: { ...rest, traceId, annotatorId, ...(taskId ? { taskId } : {}) },
  };
}

export function validateAndGroupTraces(labels: readonly HumanLabelRecord[]): TraceBucket[] {
  const rawBuckets = new Map<
    string,
    { traceId: string; earliestMs: number; entries: BucketLabel[]; modeIds: Set<string> }
  >();
  for (const raw of labels) {
    const entry = normalizeLabel(raw);
    const { traceId, failureMode } = entry.label;
    let bucket = rawBuckets.get(traceId);
    if (bucket === undefined) {
      bucket = { traceId, earliestMs: entry.createdMs, entries: [], modeIds: new Set() };
      rawBuckets.set(traceId, bucket);
    } else if (entry.createdMs < bucket.earliestMs) {
      bucket.earliestMs = entry.createdMs;
    }
    const rawMode = failureMode?.trim();
    if (rawMode !== undefined && rawMode.length > 0) bucket.modeIds.add(normalizeModeId(rawMode));
    bucket.entries.push(entry);
  }
  return [...rawBuckets.values()]
    .map((b): TraceBucket => ({
      traceId: b.traceId,
      earliestMs: b.earliestMs,
      modeIds: b.modeIds,
      labels: b.entries
        .sort((a, c) => a.createdMs - c.createdMs || a.label.id.localeCompare(c.label.id))
        .map((e) => e.label),
    }))
    .sort((a, b) => a.earliestMs - b.earliestMs || a.traceId.localeCompare(b.traceId));
}
