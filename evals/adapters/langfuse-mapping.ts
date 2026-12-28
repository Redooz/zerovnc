import type { TraceEvent } from "../../src/domain/execution/types.ts";
import type { EvalCheckOutcome, EvalTelemetryBundle } from "../ports.ts";
import { redactText, redactValue } from "../redaction.ts";

export { mapLangfuseScoresToSnapshot } from "./langfuse-score-mapping.ts";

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

function buildUsage(
  input: number | undefined,
  output: number | undefined,
  total: number | undefined,
): LangfuseUsage | undefined {
  if (input === undefined && output === undefined && total === undefined) return undefined;
  return {
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(total === undefined ? {} : { total }),
  };
}

function extractUsage(payload: Readonly<Record<string, unknown>>): LangfuseUsage | undefined {
  const source = isPlainObject(payload.usage)
    ? payload.usage
    : isPlainObject(payload.tokens)
      ? payload.tokens
      : undefined;
  if (source === undefined) {
    const input = asFiniteNumber(payload.prompt_tokens);
    const output = asFiniteNumber(payload.completion_tokens);
    const total = input !== undefined && output !== undefined ? input + output : undefined;
    return buildUsage(input, output, total);
  }
  const input = asFiniteNumber(source.input ?? source.promptTokens ?? source.inputTokens);
  const output = asFiniteNumber(source.output ?? source.completionTokens ?? source.outputTokens);
  const total = asFiniteNumber(source.total ?? source.totalTokens);
  return buildUsage(input, output, total);
}

function formatEventTimestamp(event: TraceEvent, secrets: readonly string[]): string {
  const ms = event.at instanceof Date ? event.at.getTime() : Number.NaN;
  if (!Number.isFinite(ms)) {
    throw new Error(redactText(`TraceEvent "${event.spanId}" has an invalid timestamp`, secrets));
  }
  return event.at.toISOString();
}

function resolveTraceTimestamp(traces: readonly TraceEvent[], secrets: readonly string[]): string {
  let earliestIso: string | undefined;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const event of traces) {
    const iso = formatEventTimestamp(event, secrets);
    const ms = event.at.getTime();
    if (ms < earliestMs) {
      earliestMs = ms;
      earliestIso = iso;
    }
  }
  return earliestIso ?? new Date().toISOString();
}

function computeEndTime(at: Date, latencyMs: number | undefined): string | undefined {
  if (latencyMs === undefined || latencyMs < 0) return undefined;
  const endDate = new Date(at.getTime() + latencyMs);
  return Number.isFinite(endDate.getTime()) ? endDate.toISOString() : undefined;
}

function extractGenerationFields(payload: Readonly<Record<string, unknown>>) {
  const model =
    asNonEmptyString(payload.served_by) ??
    asNonEmptyString(payload.configured_model) ??
    asNonEmptyString(payload.model);
  const promptVersion = asNonEmptyString(payload.prompt_version) ?? asNonEmptyString(payload.promptVersion);
  const cost = asFiniteNumber(payload.cost_usd) ?? asFiniteNumber(payload.cost);
  const usage = extractUsage(payload);
  return { model, promptVersion, cost, usage };
}

function buildObservationEvent(
  traceId: string,
  event: TraceEvent,
  secrets: readonly string[],
): LangfuseIngestionEvent {
  const startTime = formatEventTimestamp(event, secrets);
  const payload = redactValue(event.payload, secrets);
  const observationId = `${traceId}:${redactText(event.spanId, secrets)}`;
  const parentObservationId =
    event.parentSpanId === null ? undefined : `${traceId}:${redactText(event.parentSpanId, secrets)}`;
  const latencyMs = asFiniteNumber(payload.latency_ms) ?? asFiniteNumber(payload.latencyMs);
  const endTime = computeEndTime(event.at, latencyMs);

  const baseBody: Record<string, unknown> = {
    id: observationId,
    traceId,
    name: event.kind,
    startTime,
    ...(endTime === undefined ? {} : { endTime }),
    ...(parentObservationId === undefined ? {} : { parentObservationId }),
    metadata: { ...payload, kind: event.kind },
  };

  if (!GENERATION_KINDS.has(event.kind)) {
    return { id: observationId, type: "span-create", timestamp: startTime, body: baseBody };
  }

  const { model, promptVersion, cost, usage } = extractGenerationFields(payload);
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
      metadata: { automated: true, axis: scoreName },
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
  const traceTimestamp = resolveTraceTimestamp(bundle.traces, secrets);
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
