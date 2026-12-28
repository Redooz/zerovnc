import { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { MIGRATIONS } from "../../src/adapters/outbound/sqlite/migrations.ts";
import type { TraceEvent } from "../../src/domain/execution/types.ts";
import type { TaskId } from "../../src/domain/tasks/task.ts";
import {
  createLabelSourceFromEnv,
  createTelemetrySinkFromEnv,
  LangfuseAdapter,
  NoopTelemetrySink,
  type FetchLike,
} from "../../evals/adapters/langfuse-adapter.ts";
import {
  buildLangfuseIngestionBatch,
  mapLangfuseScoresToSnapshot,
} from "../../evals/adapters/langfuse-mapping.ts";
import {
  readLabelSnapshot,
  writeLabelSnapshot,
  writeTaxonomyReport,
  writeTraceBundle,
} from "../../evals/adapters/local-diagnosis-store.ts";
import { SqliteTraceSource } from "../../evals/adapters/sqlite-trace-source.ts";
import { buildTraceBundle, createEmptyTaxonomy } from "../../evals/diagnosis/index.ts";
import type { EvalTelemetryBundle, LabelSnapshot } from "../../evals/ports.ts";
import { REDACTED } from "../../evals/redaction.ts";

const PUB_KEY = "pk-lf-test-123";
const SEC_KEY = "sk-lf-test-456";
const APP_SECRET = "agent-bearer-secret-789";

function createMigratedDb(): Database {
  const db = new Database(":memory:");
  for (const migration of MIGRATIONS) {
    db.run(migration.sql);
  }
  return db;
}

function makeBundle(traces: readonly TraceEvent[] = []): EvalTelemetryBundle {
  return {
    evalRunId: "eval-run-1",
    fixtureId: "fx-create",
    trialIndex: 2,
    mode: "reliability",
    taskId: "task-1",
    verdict: "fail",
    segment: {
      app: "dolibarr",
      locale: "en_US",
      level: "easy",
      split: "development",
      task_type: "mutation",
    },
    checks: [
      { name: "status", outcome: "pass", detail: "matched" },
      { name: "app_state", outcome: "fail", detail: `bad ${APP_SECRET}` },
      { name: "answer", outcome: "not_evaluated", detail: "skipped" },
    ],
    traces,
    metadata: { secretNote: `leaked ${APP_SECRET}` },
  };
}

describe("SqliteTraceSource", () => {
  it("reads events ordered by seq from migrated in-memory database and preserves caller handle on close", async () => {
    const db = createMigratedDb();
    db.run(
      "INSERT INTO trace_events (task_id, span_id, parent_span_id, kind, at, payload) VALUES (?, ?, ?, ?, ?, ?)",
      ["task-a", "s1", null, "task_started", "2026-01-01T10:00:00.000Z", JSON.stringify({ step: 1 })],
    );
    db.run(
      "INSERT INTO trace_events (task_id, span_id, parent_span_id, kind, at, payload) VALUES (?, ?, ?, ?, ?, ?)",
      ["task-b", "s-other", null, "task_started", "2026-01-01T10:00:00.000Z", JSON.stringify({})],
    );
    db.run(
      "INSERT INTO trace_events (task_id, span_id, parent_span_id, kind, at, payload) VALUES (?, ?, ?, ?, ?, ?)",
      ["task-a", "s2", "s1", "model_call", "2026-01-01T10:00:01.000Z", JSON.stringify({ model: "m1" })],
    );

    const source = new SqliteTraceSource(db);
    const events = await source.readByTaskId("task-a");
    expect(events).toHaveLength(2);
    expect(events[0]?.spanId).toBe("s1");
    expect(events[0]?.parentSpanId).toBeNull();
    expect(events[0]?.kind).toBe("task_started");
    expect(events[0]?.at.toISOString()).toBe("2026-01-01T10:00:00.000Z");
    expect(events[0]?.payload).toEqual({ step: 1 });
    expect(events[1]?.spanId).toBe("s2");
    expect(events[1]?.parentSpanId).toBe("s1");
    expect(events[1]?.kind).toBe("model_call");

    source.close();
    expect(db.query("SELECT COUNT(*) as c FROM trace_events").get()).toEqual({ c: 3 });
    db.close();
  });

  it("opens a file path readonly and rejects malformed payloads or timestamps", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zerovnc-sqlite-trace-"));
    const dbPath = join(dir, "agent.sqlite");
    try {
      const setup = new Database(dbPath);
      for (const migration of MIGRATIONS) setup.run(migration.sql);
      setup.run(
        "INSERT INTO trace_events (task_id, span_id, parent_span_id, kind, at, payload) VALUES (?, ?, ?, ?, ?, ?)",
        ["bad-json", "s1", null, "error", "2026-01-01T10:00:00.000Z", "{oops"],
      );
      setup.run(
        "INSERT INTO trace_events (task_id, span_id, parent_span_id, kind, at, payload) VALUES (?, ?, ?, ?, ?, ?)",
        ["bad-shape", "s2", null, "error", "2026-01-01T10:00:00.000Z", "[1,2,3]"],
      );
      setup.run(
        "INSERT INTO trace_events (task_id, span_id, parent_span_id, kind, at, payload) VALUES (?, ?, ?, ?, ?, ?)",
        ["bad-date", "s3", null, "error", "not-a-date", "{}"],
      );
      setup.close();

      const source = new SqliteTraceSource(dbPath);
      await expect(source.readByTaskId("missing")).resolves.toEqual([]);
      await expect(source.readByTaskId("bad-json")).rejects.toThrow(/Invalid JSON payload/i);
      await expect(source.readByTaskId("bad-shape")).rejects.toThrow(/Expected JSON object payload/i);
      await expect(source.readByTaskId("bad-date")).rejects.toThrow(/Invalid timestamp/i);
      source.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Langfuse mapping and adapter", () => {
  it("builds redacted v4 ingestion batch with generations, spans, and typed scores", () => {
    const traces: TraceEvent[] = [
      {
        taskId: "task-1" as TaskId,
        spanId: "s1",
        parentSpanId: null,
        kind: "planner_cycle",
        at: new Date("2026-01-01T10:00:00.000Z"),
        payload: { model: "openrouter/test", promptVersion: "p-v2", latencyMs: 250, tokens: { input: 10, output: 5, total: 15 }, cost: 0.01 },
      },
      {
        taskId: "task-1" as TaskId,
        spanId: "s2",
        parentSpanId: "s1",
        kind: "action",
        at: new Date("2026-01-01T10:00:01.000Z"),
        payload: { text: `typed ${APP_SECRET}` },
      },
    ];

    const batch = buildLangfuseIngestionBatch(makeBundle(traces), [APP_SECRET]);
    expect(batch.batch).toHaveLength(6);

    const traceEvent = batch.batch[0]!;
    expect(traceEvent.type).toBe("trace-create");
    expect(traceEvent.id).toBe("eval-run-1:fx-create:2");
    expect(traceEvent.body.tags).toEqual([
      "mode:reliability",
      "app:dolibarr",
      "locale:en_US",
      "level:easy",
      "split:development",
      "task_type:mutation",
      "verdict:fail",
    ]);

    const genEvent = batch.batch[1]!;
    expect(genEvent.type).toBe("generation-create");
    expect(genEvent.body.model).toBe("openrouter/test");
    expect(genEvent.body.usage).toEqual({ input: 10, output: 5, total: 15 });
    expect(genEvent.body.endTime).toBe("2026-01-01T10:00:00.250Z");

    const spanEvent = batch.batch[2]!;
    expect(spanEvent.type).toBe("span-create");
    expect(spanEvent.body.parentObservationId).toBe("eval-run-1:fx-create:2:s1");

    const scoreEvents = batch.batch.slice(3);
    expect(scoreEvents.map((s) => s.body)).toEqual([
      expect.objectContaining({
        name: "status",
        dataType: "NUMERIC",
        value: 1,
        comment: "matched",
        metadata: { automated: true, axis: "status" },
      }),
      expect.objectContaining({
        name: "app_state",
        dataType: "NUMERIC",
        value: 0,
        comment: `bad ${REDACTED}`,
        metadata: { automated: true, axis: "app_state" },
      }),
      expect.objectContaining({
        name: "answer",
        dataType: "CATEGORICAL",
        stringValue: "not_evaluated",
        comment: "skipped",
        metadata: { automated: true, axis: "answer" },
      }),
    ]);
    expect(JSON.stringify(batch)).not.toContain(APP_SECRET);
  });

  it("maps real src snake_case model_call and planner_cycle payloads, earliest traceTimestamp, and safe endTime", () => {
    const traces: TraceEvent[] = [
      {
        taskId: "task-1" as TaskId,
        spanId: "s-late",
        parentSpanId: "s-early",
        kind: "model_call",
        at: new Date("2026-01-01T10:00:05.000Z"),
        payload: {
          role: "planner",
          configured_model: "openrouter/configured",
          served_by: "openrouter/served",
          prompt_version: "planner-v7",
          prompt_tokens: 120,
          completion_tokens: 30,
          cost_usd: 0.0042,
          latency_ms: 850,
          outcome: "ok",
          failure: null,
        },
      },
      {
        taskId: "task-1" as TaskId,
        spanId: "s-early",
        parentSpanId: null,
        kind: "planner_cycle",
        at: new Date("2026-01-01T10:00:00.000Z"),
        payload: {
          cycle: 1,
          phase: "end",
          stop: "tool_use",
          tool_calls: 2,
          prompt_version: "planner-v7",
          failure: null,
        },
      },
      {
        taskId: "task-1" as TaskId,
        spanId: "s-huge",
        parentSpanId: "s-early",
        kind: "model_call",
        at: new Date("2026-01-01T10:00:10.000Z"),
        payload: {
          configured_model: "openrouter/fallback",
          served_by: null,
          prompt_tokens: 50,
          latency_ms: 1e18,
        },
      },
    ];

    const batch = buildLangfuseIngestionBatch(makeBundle(traces), [APP_SECRET]);
    const traceEvent = batch.batch[0]!;
    expect(traceEvent.timestamp).toBe("2026-01-01T10:00:00.000Z");

    const modelCall = batch.batch[1]!;
    expect(modelCall.type).toBe("generation-create");
    expect(modelCall.body.model).toBe("openrouter/served");
    expect(modelCall.body.usage).toEqual({ input: 120, output: 30, total: 150 });
    expect(modelCall.body.endTime).toBe("2026-01-01T10:00:05.850Z");
    expect(modelCall.body.metadata).toEqual(
      expect.objectContaining({ promptVersion: "planner-v7", cost: 0.0042, latencyMs: 850 }),
    );

    const plannerCycle = batch.batch[2]!;
    expect(plannerCycle.type).toBe("generation-create");
    expect(plannerCycle.body.metadata).toEqual(expect.objectContaining({ promptVersion: "planner-v7" }));

    const hugeLatency = batch.batch[3]!;
    expect(hugeLatency.body.model).toBe("openrouter/fallback");
    expect(hugeLatency.body.usage).toEqual({ input: 50 });
    expect("endTime" in hugeLatency.body).toBe(false);
  });

  it("redacts secrets in invalid span timestamps, score ids, timestamps, and null-prototype gulf values", () => {
    const badTrace: TraceEvent = {
      taskId: "task-1" as TaskId,
      spanId: `span-${APP_SECRET}`,
      parentSpanId: null,
      kind: "action",
      at: new Date("invalid"),
      payload: {},
    };
    expect(() => buildLangfuseIngestionBatch(makeBundle([badTrace]), [APP_SECRET])).toThrow(
      new RegExp(`span-${REDACTED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );

    const nullProtoGulf = Object.assign(Object.create(null) as Record<string, unknown>, {
      bad: APP_SECRET,
    });
    let gulfErr = "";
    try {
      mapLangfuseScoresToSnapshot(
        [
          {
            id: `sc-${APP_SECRET}`,
            traceId: "tr-2",
            timestamp: "2026-01-01T12:00:00.000Z",
            metadata: { gulf: nullProtoGulf },
          },
        ],
        "2026-01-02T00:00:00.000Z",
        [APP_SECRET],
      );
    } catch (error) {
      gulfErr = error instanceof Error ? error.message : String(error);
    }
    expect(gulfErr).toContain("invalid gulf tag");
    expect(gulfErr).not.toContain(APP_SECRET);

    let tsErr = "";
    try {
      mapLangfuseScoresToSnapshot(
        [{ id: `sc-${APP_SECRET}`, traceId: "tr-2", timestamp: "not-a-date" }],
        "2026-01-02T00:00:00.000Z",
        [APP_SECRET],
      );
    } catch (error) {
      tsErr = error instanceof Error ? error.message : String(error);
    }
    expect(tsErr).toContain("invalid timestamp");
    expect(tsErr).not.toContain(APP_SECRET);
  });

  it("filters automated API scores and falls back from whitespace stringValue to comment", () => {
    const snapshot = mapLangfuseScoresToSnapshot(
      [
        {
          id: "auto-api",
          traceId: "tr-1",
          name: "status",
          source: "API",
          value: 1,
          timestamp: "2026-01-01T12:00:00.000Z",
        },
        {
          id: "auto-meta",
          traceId: "tr-1",
          name: "status",
          source: "ANNOTATION",
          authorUserId: "bot",
          metadata: { automated: true },
          timestamp: "2026-01-01T12:00:00.000Z",
        },
        {
          id: "human-api-with-author",
          traceId: "tr-1",
          name: "open_code",
          source: "API",
          authorUserId: "reviewer-2",
          stringValue: "   ",
          comment: "missed modal",
          timestamp: "2026-01-01T12:00:00.000Z",
        },
        {
          id: "human-annotation",
          traceId: "tr-2",
          name: "open_code",
          source: "ANNOTATION",
          stringValue: "wrong tab",
          timestamp: "2026-01-01T12:01:00.000Z",
        },
      ],
      "2026-01-02T00:00:00.000Z",
      [],
    );

    expect(snapshot.labels.map((label) => label.id)).toEqual([
      "human-api-with-author",
      "human-annotation",
    ]);
    expect(snapshot.labels[0]?.openCode).toBe("missed modal");
    expect(snapshot.labels[1]?.openCode).toBe("wrong tab");
  });

  it("maps Langfuse scores to redacted HumanLabelRecord snapshots and validates gulf", () => {
    const snapshot = mapLangfuseScoresToSnapshot(
      [
        {
          id: "sc-1",
          traceId: "tr-1",
          name: "failure_mode",
          stringValue: "Wrong button",
          comment: `note ${APP_SECRET}`,
          authorUserId: "reviewer-1",
          timestamp: "2026-01-01T12:00:00.000Z",
          metadata: { gulf: "comprehension", taskId: "task-9", segment: { app: "dolibarr" } },
        },
      ],
      "2026-01-02T00:00:00.000Z",
      [APP_SECRET],
    );

    expect(snapshot.source).toBe("langfuse");
    expect(snapshot.labels).toEqual([
      {
        id: "sc-1",
        traceId: "tr-1",
        taskId: "task-9",
        annotatorId: "reviewer-1",
        openCode: `note ${REDACTED}`,
        failureMode: "Wrong button",
        gulf: "comprehension",
        label: "Wrong button",
        createdAt: "2026-01-01T12:00:00.000Z",
        metadata: { gulf: "comprehension", taskId: "task-9", segment: { app: "dolibarr" } },
      },
    ]);

    expect(() =>
      mapLangfuseScoresToSnapshot(
        [{ id: "sc-2", traceId: "tr-2", timestamp: "2026-01-01T12:00:00.000Z", metadata: { gulf: "nope" } }],
        "2026-01-02T00:00:00.000Z",
        [],
      ),
    ).toThrow(/invalid gulf tag/i);
  });

  it("sends Basic auth on recordTrial, paginates fetchLabels, and scrubs keys from errors", async () => {
    const requests: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
    const expectedAuth = `Basic ${btoa(`${PUB_KEY}:${SEC_KEY}`)}`;

    const fetchImpl: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      requests.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      if (url.endsWith("/api/public/ingestion")) {
        return new Response(JSON.stringify({ successes: [], errors: [] }), { status: 207 });
      }
      if (url.includes("page=1")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "s1", traceId: "t1", timestamp: "2026-01-01T00:00:00.000Z", authorUserId: "a1" }],
            meta: { page: 1, totalPages: 2 },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          data: [{ id: "s2", traceId: "t2", timestamp: "2026-01-01T01:00:00.000Z", source: "ANNOTATION" }],
          meta: { page: 2, totalPages: 2 },
        }),
        { status: 200 },
      );
    };

    const adapter = new LangfuseAdapter({
      baseUrl: "http://127.0.0.1:3000/",
      publicKey: PUB_KEY,
      secretKey: SEC_KEY,
      secrets: [APP_SECRET],
      fetchImpl,
    });

    await adapter.recordTrial(makeBundle());
    const snapshot = await adapter.fetchLabels({ dataset: "app:dolibarr", since: "2026-01-01T00:00:00.000Z" });

    expect(requests).toHaveLength(3);
    expect(requests[0]?.url).toBe("http://127.0.0.1:3000/api/public/ingestion");
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.auth).toBe(expectedAuth);
    expect(requests[0]?.body).not.toContain(APP_SECRET);
    expect(requests[1]?.url).toContain("fromTimestamp=2026-01-01T00%3A00%3A00.000Z");
    expect(requests[1]?.url).toContain("traceTags=app%3Adolibarr");
    expect(snapshot.labels.map((label) => label.id)).toEqual(["s1", "s2"]);

    const failingFetch: FetchLike = async () =>
      new Response(`unauthorized ${PUB_KEY} ${SEC_KEY} ${btoa(`${PUB_KEY}:${SEC_KEY}`)}`, { status: 401 });
    const failingAdapter = new LangfuseAdapter({
      baseUrl: "http://127.0.0.1:3000",
      publicKey: PUB_KEY,
      secretKey: SEC_KEY,
      fetchImpl: failingFetch,
    });

    let errMsg = "";
    try {
      await failingAdapter.recordTrial(makeBundle());
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error);
    }
    expect(errMsg).toContain("401");
    expect(errMsg).not.toContain(PUB_KEY);
    expect(errMsg).not.toContain(SEC_KEY);
    expect(errMsg).not.toContain(btoa(`${PUB_KEY}:${SEC_KEY}`));
  });

  it("rejects HTTP 207 partial ingestion errors and truncates after redacting secrets spanning char 200", async () => {
    const partialAdapter = new LangfuseAdapter({
      baseUrl: "http://127.0.0.1:3000",
      publicKey: PUB_KEY,
      secretKey: SEC_KEY,
      secrets: [APP_SECRET],
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            successes: [{ id: "ok-1" }],
            errors: [
              { id: "bad-1", message: `rejected ${APP_SECRET}` },
              { id: "bad-2", message: "invalid body" },
            ],
          }),
          { status: 207 },
        ),
    });

    let partialErr = "";
    try {
      await partialAdapter.recordTrial(makeBundle());
    } catch (error) {
      partialErr = error instanceof Error ? error.message : String(error);
    }
    expect(partialErr).toContain("2 event(s)");
    expect(partialErr).not.toContain(APP_SECRET);

    const longPrefix = "x".repeat(195);
    const boundaryAdapter = new LangfuseAdapter({
      baseUrl: "http://127.0.0.1:3000",
      publicKey: PUB_KEY,
      secretKey: SEC_KEY,
      secrets: [APP_SECRET],
      fetchImpl: async () => new Response(`${longPrefix}${APP_SECRET}-tail`, { status: 500 }),
    });

    let boundaryErr = "";
    try {
      await boundaryAdapter.recordTrial(makeBundle());
    } catch (error) {
      boundaryErr = error instanceof Error ? error.message : String(error);
    }
    expect(boundaryErr).toContain("500");
    expect(boundaryErr).not.toContain(APP_SECRET.slice(0, 5));
  });

  it("validates constructor config, propagates json TimeoutError, stops on empty page, and paginates without totalPages", async () => {
    expect(
      () => new LangfuseAdapter({ baseUrl: " ", publicKey: PUB_KEY, secretKey: SEC_KEY }),
    ).toThrow(/non-empty/);
    expect(
      () => new LangfuseAdapter({ baseUrl: "http://127.0.0.1:3000", publicKey: PUB_KEY, secretKey: SEC_KEY, timeoutMs: 0 }),
    ).toThrow(/timeoutMs/);
    expect(
      () => new LangfuseAdapter({ baseUrl: "http://127.0.0.1:3000", publicKey: PUB_KEY, secretKey: SEC_KEY, timeoutMs: Number.POSITIVE_INFINITY }),
    ).toThrow(/timeoutMs/);
    expect(
      () => new LangfuseAdapter({ baseUrl: "http://127.0.0.1:3000", publicKey: PUB_KEY, secretKey: SEC_KEY, maxPages: 1.5 }),
    ).toThrow(/maxPages/);
    expect(
      () => new LangfuseAdapter({ baseUrl: "http://127.0.0.1:3000", publicKey: PUB_KEY, secretKey: SEC_KEY, maxPages: 0 }),
    ).toThrow(/maxPages/);

    const timeoutJsonAdapter = new LangfuseAdapter({
      baseUrl: "http://127.0.0.1:3000",
      publicKey: PUB_KEY,
      secretKey: SEC_KEY,
      fetchImpl: async () => {
        const res = new Response("{}", { status: 200 });
        res.json = async () => {
          const err = new Error(`timed out reading ${SEC_KEY}`);
          err.name = "TimeoutError";
          throw err;
        };
        return res;
      },
    });
    let jsonErr = "";
    try {
      await timeoutJsonAdapter.fetchLabels();
    } catch (error) {
      jsonErr = error instanceof Error ? error.message : String(error);
    }
    expect(jsonErr).toContain("timed out reading");
    expect(jsonErr).not.toContain("invalid JSON");
    expect(jsonErr).not.toContain(SEC_KEY);

    let emptyPageCalls = 0;
    const inflatedMetaAdapter = new LangfuseAdapter({
      baseUrl: "http://127.0.0.1:3000",
      publicKey: PUB_KEY,
      secretKey: SEC_KEY,
      fetchImpl: async () => {
        emptyPageCalls += 1;
        return new Response(JSON.stringify({ data: [], meta: { page: 1, totalPages: 99 } }), { status: 200 });
      },
    });
    const emptySnapshot = await inflatedMetaAdapter.fetchLabels();
    expect(emptySnapshot.labels).toEqual([]);
    expect(emptyPageCalls).toBe(1);

    let noMetaCalls = 0;
    const noMetaAdapter = new LangfuseAdapter({
      baseUrl: "http://127.0.0.1:3000",
      publicKey: PUB_KEY,
      secretKey: SEC_KEY,
      fetchImpl: async () => {
        noMetaCalls += 1;
        if (noMetaCalls === 1) {
          const page1 = Array.from({ length: 100 }, (_, i) => ({
            id: `p1-${i}`,
            traceId: `t-${i}`,
            source: "ANNOTATION",
            timestamp: "2026-01-01T00:00:00.000Z",
          }));
          return new Response(JSON.stringify({ data: page1 }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            data: [
              { id: "p2-0", traceId: "t-100", source: "ANNOTATION", timestamp: "2026-01-01T00:00:00.000Z" },
            ],
          }),
          { status: 200 },
        );
      },
    });
    const multiPage = await noMetaAdapter.fetchLabels();
    expect(noMetaCalls).toBe(2);
    expect(multiPage.labels).toHaveLength(101);
  });

  it("returns NoopTelemetrySink / null from env factories when keys are missing", async () => {
    const sink = createTelemetrySinkFromEnv({ LANGFUSE_BASE_URL: "http://127.0.0.1:3000" });
    expect(sink).toBeInstanceOf(NoopTelemetrySink);
    await sink.recordTrial(makeBundle());
    expect(createLabelSourceFromEnv({ LANGFUSE_PUBLIC_KEY: PUB_KEY })).toBeNull();

    const env = {
      LANGFUSE_BASE_URL: "http://127.0.0.1:3000",
      LANGFUSE_PUBLIC_KEY: PUB_KEY,
      LANGFUSE_SECRET_KEY: SEC_KEY,
    };
    expect(createTelemetrySinkFromEnv(env)).toBeInstanceOf(LangfuseAdapter);
    expect(createLabelSourceFromEnv(env)).toBeInstanceOf(LangfuseAdapter);
  });
});

describe("local-diagnosis-store", () => {
  it("writes trace bundles, taxonomy reports, and round-trips validated label snapshots", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zerovnc-diagnosis-store-"));
    try {
      const bundle = buildTraceBundle({
        evalRunId: "run/1",
        report: {
          fixtureId: "fx:1",
          trialIndex: 0,
          segment: {
            app: "dolibarr",
            locale: "en_US",
            level: "easy",
            split: "development",
            task_type: "mutation",
          },
          file: "fx1.json",
          taskId: "t1",
          expectedStatus: "done",
          actualStatus: "done",
          elapsedMs: 100,
          timedOut: false,
          verdict: "pass",
          checks: [],
          summary: "ok",
          pollErrors: [],
        },
        mode: "smoke",
        traces: [],
        secrets: [],
      });
      const bundlePath = await writeTraceBundle(join(dir, "traces"), bundle);
      expect(bundlePath.endsWith("run_1-fx_1-t0.json")).toBe(true);

      const snapshot: LabelSnapshot = {
        source: "local",
        pulledAt: "2026-01-01T00:00:00.000Z",
        labels: [
          {
            id: "l1",
            traceId: "tr-1",
            annotatorId: "alice",
            failureMode: "Missed button",
            gulf: "comprehension",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      };
      const snapshotPath = join(dir, "labels", "coding.json");
      await writeLabelSnapshot(snapshotPath, snapshot);
      await expect(readLabelSnapshot(snapshotPath)).resolves.toEqual(snapshot);

      const taxonomyPath = join(dir, "tax", "report.json");
      await writeTaxonomyReport(taxonomyPath, createEmptyTaxonomy());

      const badJsonPath = join(dir, "bad.json");
      await writeFile(badJsonPath, "{broken", "utf8");
      await expect(readLabelSnapshot(badJsonPath)).rejects.toThrow(/Invalid JSON/i);

      const badSchemaPath = join(dir, "bad-schema.json");
      await writeFile(badSchemaPath, JSON.stringify({ source: "local", pulledAt: "bad", labels: [] }), "utf8");
      await expect(readLabelSnapshot(badSchemaPath)).rejects.toThrow(/Invalid label snapshot/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Langfuse Round 2 security and contract regressions", () => {
  it("redacts JSON-escaped secrets in 207 errors and malformed gulf objects, filters EVAL scores, and fails closed on invalid 207 payloads", async () => {
    const escapedSecret = 'tok"en\\val\nline';
    const baseBundle = makeBundle([]);
    const adapter = new LangfuseAdapter({
      baseUrl: "http://127.0.0.1:3000",
      publicKey: "pk-r2",
      secretKey: "sk-r2",
      secrets: [escapedSecret],
      fetchImpl: async () =>
        new Response(JSON.stringify({ successes: [], errors: [{ id: "e1", message: escapedSecret }] }), {
          status: 207,
        }),
    });
    try {
      await adapter.recordTrial(baseBundle);
      throw new Error("expected 207 rejection");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      expect(msg).toContain("partially rejected 1 event(s)");
      expect(msg).not.toContain('tok\\"en');
      expect(msg).not.toContain("tok");
    }

    const malformed207 = new LangfuseAdapter({
      baseUrl: "http://127.0.0.1:3000",
      publicKey: "pk-r2",
      secretKey: "sk-r2",
      fetchImpl: async () => new Response(JSON.stringify({ errors: "boom" }), { status: 207 }),
    });
    await expect(malformed207.recordTrial(baseBundle)).rejects.toThrow(/invalid errors payload/);

    const null207 = new LangfuseAdapter({
      baseUrl: "http://127.0.0.1:3000",
      publicKey: "pk-r2",
      secretKey: "sk-r2",
      fetchImpl: async () => new Response("null", { status: 207 }),
    });
    await expect(null207.recordTrial(baseBundle)).rejects.toThrow(/invalid errors payload/);

    const evalFiltered = mapLangfuseScoresToSnapshot(
      [
        {
          id: "eval-1",
          traceId: "tr-eval",
          name: "judge_score",
          source: "EVAL",
          value: 1,
          timestamp: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "human-1",
          traceId: "tr-human",
          name: "failure_mode",
          source: "ANNOTATION",
          authorUserId: "u1",
          stringValue: "Timeout",
          timestamp: "2026-01-01T00:00:00.000Z",
        },
      ],
      "2026-01-01T01:00:00.000Z",
      [escapedSecret],
    );
    expect(evalFiltered.labels.map((l) => l.id)).toEqual(["human-1"]);

    expect(() =>
      mapLangfuseScoresToSnapshot(
        [
          {
            id: "bad-gulf",
            traceId: "tr-bad",
            source: "ANNOTATION",
            metadata: { gulf: { reason: escapedSecret } },
            timestamp: "2026-01-01T00:00:00.000Z",
          },
        ],
        "2026-01-01T01:00:00.000Z",
        [escapedSecret],
      ),
    ).toThrow(/\[REDACTED\]/);
  });
});
