import type { TraceEvent } from "../../src/domain/execution/types.ts";
import { VALID_GULF_TAGS, type GulfTag } from "../diagnosis/types.ts";
import type {
  EvalCheckOutcome,
  EvalTelemetryBundle,
  HumanLabelRecord,
  LabelSnapshot,
} from "../ports.ts";
import { redactText, redactValue } from "../redaction.ts";

export interface LangfuseIngestionEvent {
  readonly id: string;
  readonly type: "trace-create" | "generation-create" | "span-create" | "score-create";
  readonly timestamp: string;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface LangfuseIngestionBatch {
  readonly batch: readonly LangfuseIngestionEvent[];
}

interface LangfuseUsage {
  readonly input?: number;
  readonly output?: number;
  readonly total?: number;
}

const GENERATION_KINDS = new Set(["model_call", "planner_cycle"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function extractUsage(payload: Readonly<Record<string, unknown>>): LangfuseUsage | undefined {
  const source = isPlainObject(payload.usage)
    ? payload.usage
    : isPlainObject(payload.tokens)
      ? payload.tokens
      : undefined;
  if (source === undefined) return undefined;
  const input = asFiniteNumber(source.input ?? source.promptTokens ?? source.inputTokens);
  const output = asFiniteNumber(source.output ?? source.completionTokens ?? source.outputTokens);
  const total = asFiniteNumber(source.total ?? source.totalTokens);
  if (input === undefined && output === undefined && total === undefined) return undefined;
  return {
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(total === undefined ? {} : { total }),
  };
}

function formatEventTimestamp(event: TraceEvent): string {
  const ms = event.at instanceof Date ? event.at.getTime() : Number.NaN;
  if (!Number.isFinite(ms)) {
    throw new Error(`TraceEvent "${event.spanId}" has an invalid timestamp`);
  }
  return event.at.toISOString();
}

function buildObservationEvent(
  traceId: string,
  event: TraceEvent,
  secrets: readonly string[],
): LangfuseIngestionEvent {
  const startTime = formatEventTimestamp(event);
  const payload = redactValue(event.payload, secrets);
  const isGeneration = GENERATION_KINDS.has(event.kind);
  const observationId = `${traceId}:${redactText(event.spanId, secrets)}`;
  const parentObservationId =
    event.parentSpanId === null ? undefined : `${traceId}:${redactText(event.parentSpanId, secrets)}`;
  const latencyMs = asFiniteNumber(payload.latencyMs);
  const endTime =
    latencyMs !== undefined && latencyMs >= 0
      ? new Date(event.at.getTime() + latencyMs).toISOString()
      : undefined;

  const baseBody: Record<string, unknown> = {
    id: observationId,
    traceId,
    name: event.kind,
    startTime,
    ...(endTime === undefined ? {} : { endTime }),
    ...(parentObservationId === undefined ? {} : { parentObservationId }),
    metadata: { ...payload, kind: event.kind },
  };

  if (!isGeneration) {
    return { id: observationId, type: "span-create", timestamp: startTime, body: baseBody };
  }

  const model = asNonEmptyString(payload.model);
  const promptVersion = asNonEmptyString(payload.promptVersion);
  const cost = asFiniteNumber(payload.cost);
  const usage = extractUsage(payload);
  return {
    id: observationId,
    type: "generation-create",
    timestamp: startTime,
    body: {
      ...baseBody,
      ...(model === undefined ? {} : { model }),
      ...(usage === undefined ? {} : { usage }),
      metadata: {
        ...payload,
        kind: event.kind,
        ...(promptVersion === undefined ? {} : { promptVersion }),
        ...(latencyMs === undefined ? {} : { latencyMs }),
        ...(cost === undefined ? {} : { cost }),
      },
    },
  };
}

function buildScoreEvent(
  traceId: string,
  check: EvalCheckOutcome,
  timestamp: string,
  secrets: readonly string[],
): LangfuseIngestionEvent {
  const scoreName = redactText(check.name, secrets);
  const id = `${traceId}:score:${scoreName}`;
  const detail = check.detail === undefined ? undefined : redactText(check.detail, secrets);
  const valueFields =
    check.outcome === "pass"
      ? { dataType: "NUMERIC", value: 1 }
      : check.outcome === "fail"
        ? { dataType: "NUMERIC", value: 0 }
        : { dataType: "CATEGORICAL", stringValue: "not_evaluated" };
  return {
    id,
    type: "score-create",
    timestamp,
    body: {
      id,
      traceId,
      name: scoreName,
      ...valueFields,
      ...(detail === undefined || detail.length === 0 ? {} : { comment: detail }),
    },
  };
}

function deriveTraceId(bundle: EvalTelemetryBundle, secrets: readonly string[]): string {
  return redactText(`${bundle.evalRunId}:${bundle.fixtureId}:${bundle.trialIndex}`, secrets);
}

export function buildLangfuseIngestionBatch(
  bundle: EvalTelemetryBundle,
  secrets: readonly string[],
): LangfuseIngestionBatch {
  const traceId = deriveTraceId(bundle, secrets);
  const firstEvent = bundle.traces[0];
  const traceTimestamp = firstEvent !== undefined ? formatEventTimestamp(firstEvent) : new Date().toISOString();
  const tags = [
    `mode:${bundle.mode}`,
    `app:${bundle.segment.app}`,
    `locale:${bundle.segment.locale}`,
    `level:${bundle.segment.level}`,
    `split:${bundle.segment.split}`,
    `task_type:${bundle.segment.task_type}`,
    `verdict:${bundle.verdict}`,
  ].map((tag) => redactText(tag, secrets));

  const traceEvent: LangfuseIngestionEvent = {
    id: traceId,
    type: "trace-create",
    timestamp: traceTimestamp,
    body: {
      id: traceId,
      name: redactText(`eval:${bundle.fixtureId}`, secrets),
      timestamp: traceTimestamp,
      tags,
      metadata: redactValue(
        {
          evalRunId: bundle.evalRunId,
          fixtureId: bundle.fixtureId,
          trialIndex: bundle.trialIndex,
          mode: bundle.mode,
          taskId: bundle.taskId,
          verdict: bundle.verdict,
          segment: bundle.segment,
          ...(bundle.metadata ?? {}),
        },
        secrets,
      ),
    },
  };

  const observationEvents = bundle.traces.map((event) => buildObservationEvent(traceId, event, secrets));
  const scoreEvents = bundle.checks.map((check) => buildScoreEvent(traceId, check, traceTimestamp, secrets));

  return { batch: [traceEvent, ...observationEvents, ...scoreEvents] };
}

function extractGulf(raw: Record<string, unknown>, id: string): GulfTag | undefined {
  if (raw.gulf === undefined) return undefined;
  if (typeof raw.gulf === "string" && VALID_GULF_TAGS.has(raw.gulf as GulfTag)) {
    return raw.gulf as GulfTag;
  }
  throw new Error(`Langfuse score "${id}" has invalid gulf tag "${String(raw.gulf)}"`);
}

function extractLabelValue(raw: Record<string, unknown>, secrets: readonly string[]): string | number | boolean | undefined {
  if (typeof raw.value === "number" || typeof raw.value === "boolean") return raw.value;
  if (typeof raw.stringValue === "string") return redactText(raw.stringValue, secrets);
  return undefined;
}

function extractScoreFields(raw: Record<string, unknown>, metadata: Record<string, unknown> | undefined) {
  const scoreName = asNonEmptyString(raw.name);
  const openCode =
    asNonEmptyString(metadata?.openCode) ??
    (scoreName === "open_code" ? asNonEmptyString(raw.stringValue ?? raw.comment) : asNonEmptyString(raw.comment));
  const failureMode =
    asNonEmptyString(metadata?.failureMode) ??
    (scoreName === "failure_mode" ? asNonEmptyString(raw.stringValue) : undefined);
  const taskId = asNonEmptyString(metadata?.taskId);
  const annotatorId = asNonEmptyString(raw.authorUserId) ?? asNonEmptyString(raw.source) ?? "unknown";
  return { openCode, failureMode, taskId, annotatorId };
}

function mapSingleScore(raw: unknown, secrets: readonly string[]): HumanLabelRecord {
  if (!isPlainObject(raw)) {
    throw new Error("Langfuse score entry must be an object");
  }
  const id = asNonEmptyString(raw.id);
  const traceId = asNonEmptyString(raw.traceId);
  if (id === undefined || traceId === undefined) {
    throw new Error("Langfuse score entry requires non-empty id and traceId");
  }
  const createdRaw = asNonEmptyString(raw.timestamp ?? raw.createdAt);
  if (createdRaw === undefined || !Number.isFinite(Date.parse(createdRaw))) {
    throw new Error(`Langfuse score "${id}" has invalid timestamp`);
  }
  const metadata = isPlainObject(raw.metadata) ? raw.metadata : undefined;
  const gulf = metadata !== undefined ? extractGulf(metadata, id) : undefined;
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
  return {
    source: "langfuse",
    pulledAt,
    labels: scores.map((score) => mapSingleScore(score, secrets)),
  };
}
