import { VALID_GULF_TAGS, type GulfTag } from "../diagnosis/types.ts";
import type { HumanLabelRecord, LabelSnapshot } from "../ports.ts";
import { redactText, redactValue } from "../redaction.ts";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function formatUnknown(value: unknown): string {
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }
  return String(value);
}

function isAutomatedScore(raw: Record<string, unknown>): boolean {
  const metadata = isPlainObject(raw.metadata) ? raw.metadata : undefined;
  if (metadata?.automated === true) return true;
  if (raw.source === "EVAL") return true;
  return raw.source === "API" && asNonEmptyString(raw.authorUserId) === undefined;
}

function extractGulf(raw: Record<string, unknown>, id: string, secrets: readonly string[]): GulfTag | undefined {
  if (raw.gulf === undefined) return undefined;
  if (typeof raw.gulf === "string" && VALID_GULF_TAGS.has(raw.gulf as GulfTag)) {
    return raw.gulf as GulfTag;
  }
  const formatted = formatUnknown(redactValue(raw.gulf, secrets));
  throw new Error(redactText(`Langfuse score "${id}" has invalid gulf tag "${formatted}"`, secrets));
}

function extractLabelValue(
  raw: Record<string, unknown>,
  secrets: readonly string[],
): string | number | boolean | undefined {
  if (typeof raw.value === "number" || typeof raw.value === "boolean") return raw.value;
  if (typeof raw.stringValue === "string") return redactText(raw.stringValue, secrets);
  return undefined;
}

function extractScoreFields(raw: Record<string, unknown>, metadata: Record<string, unknown> | undefined) {
  const scoreName = asNonEmptyString(raw.name);
  const openCode =
    asNonEmptyString(metadata?.openCode) ??
    (scoreName === "open_code"
      ? (asNonEmptyString(raw.stringValue) ?? asNonEmptyString(raw.comment))
      : asNonEmptyString(raw.comment));
  const failureMode =
    asNonEmptyString(metadata?.failureMode) ??
    (scoreName === "failure_mode" ? asNonEmptyString(raw.stringValue) : undefined);
  const taskId = asNonEmptyString(metadata?.taskId);
  const annotatorId = asNonEmptyString(raw.authorUserId) ?? asNonEmptyString(raw.source) ?? "unknown";
  return { openCode, failureMode, taskId, annotatorId };
}

function mapSingleScore(raw: Record<string, unknown>, secrets: readonly string[]): HumanLabelRecord {
  const id = asNonEmptyString(raw.id);
  const traceId = asNonEmptyString(raw.traceId);
  if (id === undefined || traceId === undefined) {
    throw new Error("Langfuse score entry requires non-empty id and traceId");
  }
  const createdRaw = asNonEmptyString(raw.timestamp ?? raw.createdAt);
  if (createdRaw === undefined || !Number.isFinite(Date.parse(createdRaw))) {
    throw new Error(redactText(`Langfuse score "${id}" has invalid timestamp`, secrets));
  }
  const metadata = isPlainObject(raw.metadata) ? raw.metadata : undefined;
  const gulf = metadata !== undefined ? extractGulf(metadata, id, secrets) : undefined;
  const fields = extractScoreFields(raw, metadata);
  const labelValue = extractLabelValue(raw, secrets);

  return {
    id: redactText(id, secrets),
    traceId: redactText(traceId, secrets),
    ...(fields.taskId === undefined ? {} : { taskId: redactText(fields.taskId, secrets) }),
    annotatorId: redactText(fields.annotatorId, secrets),
    ...(fields.openCode === undefined ? {} : { openCode: redactText(fields.openCode, secrets) }),
    ...(fields.failureMode === undefined ? {} : { failureMode: redactText(fields.failureMode, secrets) }),
    ...(gulf === undefined ? {} : { gulf }),
    ...(labelValue === undefined ? {} : { label: labelValue }),
    createdAt: new Date(createdRaw).toISOString(),
    ...(metadata === undefined ? {} : { metadata: redactValue(metadata, secrets) }),
  };
}

export function mapLangfuseScoresToSnapshot(
  scores: readonly unknown[],
  pulledAt: string,
  secrets: readonly string[],
): LabelSnapshot {
  const labels: HumanLabelRecord[] = [];
  for (const score of scores) {
    if (!isPlainObject(score)) {
      throw new Error("Langfuse score entry must be an object");
    }
    if (isAutomatedScore(score)) continue;
    labels.push(mapSingleScore(score, secrets));
  }
  return { source: "langfuse", pulledAt, labels };
}
