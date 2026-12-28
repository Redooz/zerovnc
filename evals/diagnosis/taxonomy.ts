import type { HumanLabelRecord, LabelSnapshot } from "../ports.ts";
import {
  buildSaturationReport,
  DEFAULT_SATURATION_MILESTONES,
  DEFAULT_SATURATION_TAIL_TARGET,
} from "./saturation.ts";
import {
  VALID_GULF_TAGS,
  type FailureModeExemplar,
  type FailureModeSummary,
  type GulfTag,
  type LabelConflict,
  type OpenCodeSummary,
  type TaxonomyReport,
} from "./types.ts";

export { DEFAULT_SATURATION_MILESTONES, DEFAULT_SATURATION_TAIL_TARGET };

export interface BuildTaxonomyOptions {
  readonly milestones?: readonly number[];
  readonly saturationTailTarget?: number;
  readonly traceUrlForId?: (traceId: string) => string | undefined;
}

interface TraceBucket {
  readonly traceId: string;
  earliestMs: number;
  readonly labels: HumanLabelRecord[];
  readonly modeIds: Set<string>;
}

interface ModeAccumulator {
  readonly id: string;
  readonly name: string;
  gulf: GulfTag | undefined;
  readonly traceIds: Set<string>;
  readonly segmentCounts: Map<string, Map<string, number>>;
  readonly exemplars: Map<string, FailureModeExemplar>;
}

export function createEmptyTaxonomy(
  source: string = "none",
  pulledAt: string = new Date(0).toISOString(),
): TaxonomyReport {
  return {
    source,
    pulledAt,
    uniqueTraceCount: 0,
    totalLabelCount: 0,
    openCodes: [],
    failureModes: [],
    conflicts: [],
    saturation: buildSaturationReport([], DEFAULT_SATURATION_MILESTONES, DEFAULT_SATURATION_TAIL_TARGET),
  };
}

function normalizeModeId(name: string): string {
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

function validatePositiveInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer, got ${value}`);
  }
}

function validateOptions(options: BuildTaxonomyOptions | undefined): {
  readonly milestones: readonly number[];
  readonly tailTarget: number;
} {
  const milestones = options?.milestones ?? DEFAULT_SATURATION_MILESTONES;
  if (milestones.length === 0) {
    throw new Error("milestones must contain at least one positive integer");
  }
  for (const target of milestones) validatePositiveInt(target, "milestone");
  const tailTarget = options?.saturationTailTarget ?? DEFAULT_SATURATION_TAIL_TARGET;
  validatePositiveInt(tailTarget, "saturationTailTarget");
  return { milestones: [...new Set(milestones)].sort((a, b) => a - b), tailTarget };
}

function validateAndGroupTraces(labels: readonly HumanLabelRecord[]): TraceBucket[] {
  const buckets = new Map<string, TraceBucket>();
  for (const label of labels) {
    if (label.traceId.trim().length === 0) throw new Error("Label traceId must be non-empty");
    if (label.annotatorId.trim().length === 0) throw new Error("Label annotatorId must be non-empty");
    const createdMs = Date.parse(label.createdAt);
    if (!Number.isFinite(createdMs)) {
      throw new Error(`Label "${label.id}" has invalid createdAt timestamp "${label.createdAt}"`);
    }
    if (label.gulf !== undefined && !VALID_GULF_TAGS.has(label.gulf)) {
      throw new Error(`Label "${label.id}" has invalid gulf tag "${String(label.gulf)}"`);
    }
    let bucket = buckets.get(label.traceId);
    if (bucket === undefined) {
      bucket = { traceId: label.traceId, earliestMs: createdMs, labels: [], modeIds: new Set() };
      buckets.set(label.traceId, bucket);
    } else if (createdMs < bucket.earliestMs) {
      bucket.earliestMs = createdMs;
    }
    bucket.labels.push(label);
  }
  return [...buckets.values()].sort(
    (a, b) => a.earliestMs - b.earliestMs || a.traceId.localeCompare(b.traceId),
  );
}

function collectOpenCodes(buckets: readonly TraceBucket[]): OpenCodeSummary[] {
  const codeTraces = new Map<string, Set<string>>();
  for (const bucket of buckets) {
    for (const label of bucket.labels) {
      const code = label.openCode?.trim();
      if (code === undefined || code.length === 0) continue;
      let traces = codeTraces.get(code);
      if (traces === undefined) {
        traces = new Set();
        codeTraces.set(code, traces);
      }
      traces.add(bucket.traceId);
    }
  }
  return [...codeTraces.entries()]
    .map(([code, traceSet]) => {
      const traceIds = [...traceSet].sort();
      return { code, count: traceIds.length, traceIds };
    })
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

function recordTraceSegments(
  target: Map<string, Map<string, number>>,
  labels: readonly HumanLabelRecord[],
): void {
  const seen = new Set<string>();
  for (const label of labels) {
    const rawSegment = label.metadata?.segment;
    if (rawSegment === null || typeof rawSegment !== "object" || Array.isArray(rawSegment)) continue;
    for (const [key, value] of Object.entries(rawSegment)) {
      if (typeof value !== "string" || value.trim().length === 0) continue;
      const pairKey = `${key}\0${value}`;
      if (seen.has(pairKey)) continue;
      seen.add(pairKey);
      let values = target.get(key);
      if (values === undefined) {
        values = new Map();
        target.set(key, values);
      }
      values.set(value, (values.get(value) ?? 0) + 1);
    }
  }
}

function recordModeLabel(
  modes: Map<string, ModeAccumulator>,
  bucket: TraceBucket,
  label: HumanLabelRecord,
  traceUrlForId: ((traceId: string) => string | undefined) | undefined,
): void {
  const rawName = label.failureMode?.trim();
  if (rawName === undefined || rawName.length === 0) return;
  const id = normalizeModeId(rawName);
  let acc = modes.get(id);
  if (acc === undefined) {
    acc = { id, name: rawName, gulf: label.gulf, traceIds: new Set(), segmentCounts: new Map(), exemplars: new Map() };
    modes.set(id, acc);
  } else if (label.gulf !== undefined) {
    if (acc.gulf !== undefined && acc.gulf !== label.gulf) {
      throw new Error(`Conflicting gulf tags for failure mode "${id}": "${acc.gulf}" vs "${label.gulf}"`);
    }
    acc.gulf = label.gulf;
  }
  bucket.modeIds.add(id);
  if (!acc.traceIds.has(bucket.traceId)) {
    acc.traceIds.add(bucket.traceId);
    recordTraceSegments(acc.segmentCounts, bucket.labels);
  }
  if (!acc.exemplars.has(bucket.traceId)) {
    const traceUrl = traceUrlForId?.(bucket.traceId);
    acc.exemplars.set(bucket.traceId, {
      traceId: bucket.traceId,
      ...(label.taskId === undefined ? {} : { taskId: label.taskId }),
      ...(traceUrl === undefined ? {} : { traceUrl }),
    });
  }
}

function toSegmentCountObject(
  map: Map<string, Map<string, number>>,
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const [key, values] of [...map.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const inner: Record<string, number> = {};
    for (const [val, count] of [...values.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      inner[val] = count;
    }
    out[key] = inner;
  }
  return out;
}

function collectFailureModes(
  buckets: readonly TraceBucket[],
  traceUrlForId: ((traceId: string) => string | undefined) | undefined,
): FailureModeSummary[] {
  const modes = new Map<string, ModeAccumulator>();
  for (const bucket of buckets) {
    for (const label of bucket.labels) {
      recordModeLabel(modes, bucket, label, traceUrlForId);
    }
  }
  const denom = buckets.length;
  return [...modes.values()]
    .map((acc): FailureModeSummary => {
      if (acc.gulf === undefined) {
        throw new Error(`Failure mode "${acc.name}" is missing a gulf tag`);
      }
      return {
        id: acc.id,
        name: acc.name,
        gulf: acc.gulf,
        count: acc.traceIds.size,
        rate: denom === 0 ? 0 : acc.traceIds.size / denom,
        segmentCounts: toSegmentCountObject(acc.segmentCounts),
        exemplars: [...acc.exemplars.values()],
        linkedEvaluator: "none",
      };
    })
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
}

function collectConflicts(buckets: readonly TraceBucket[]): LabelConflict[] {
  const conflicts: LabelConflict[] = [];
  for (const bucket of buckets) {
    const byAnnotator = new Map<string, Set<string>>();
    for (const label of bucket.labels) {
      const rawName = label.failureMode?.trim();
      if (rawName === undefined || rawName.length === 0) continue;
      let set = byAnnotator.get(label.annotatorId);
      if (set === undefined) {
        set = new Set();
        byAnnotator.set(label.annotatorId, set);
      }
      set.add(normalizeModeId(rawName));
    }
    if (byAnnotator.size < 2) continue;
    const signatures = new Set(
      [...byAnnotator.values()].map((set) => [...set].sort().join("\0")),
    );
    if (signatures.size > 1) {
      conflicts.push({
        traceId: bucket.traceId,
        annotatorIds: [...byAnnotator.keys()].sort(),
        failureModes: [...bucket.modeIds].sort(),
      });
    }
  }
  return conflicts;
}

export function buildTaxonomyReport(
  snapshot: LabelSnapshot,
  options?: BuildTaxonomyOptions,
): TaxonomyReport {
  const { milestones, tailTarget } = validateOptions(options);
  const buckets = validateAndGroupTraces(snapshot.labels);
  const failureModes = collectFailureModes(buckets, options?.traceUrlForId);
  return {
    source: snapshot.source,
    pulledAt: snapshot.pulledAt,
    uniqueTraceCount: buckets.length,
    totalLabelCount: snapshot.labels.length,
    openCodes: collectOpenCodes(buckets),
    failureModes,
    conflicts: collectConflicts(buckets),
    saturation: buildSaturationReport(buckets, milestones, tailTarget),
  };
}
