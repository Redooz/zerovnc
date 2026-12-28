import { describe, expect, it } from "bun:test";
import type { TraceEvent } from "../../src/domain/execution/types.ts";
import type { TaskId } from "../../src/domain/tasks/task.ts";
import {
  buildTaxonomyReport,
  buildTraceBundle,
  collectTraceBundle,
  compareSingleLever,
  createEmptyTaxonomy,
  DEFAULT_SATURATION_MILESTONES,
  DEFAULT_SATURATION_TAIL_TARGET,
  type SingleLeverSpec,
} from "../../evals/diagnosis/index.ts";
import type { Segment } from "../../evals/fixtures/schema.ts";
import type { HumanLabelRecord, LabelSnapshot, TraceSource } from "../../evals/ports.ts";
import { REDACTED } from "../../evals/redaction.ts";
import type { TrialReport } from "../../evals/runner/report-types.ts";
import type { SerializedEvalReport } from "../../evals/runner/report.ts";
import type { TaskQualityTag, TaskReliabilitySummary } from "../../evals/runner/reliability.ts";

const SECRET_TOKEN = "sk-super-secret-token-999";
const SECRET_PASS = "vnc-pass-42";
const SECRETS = [SECRET_TOKEN, SECRET_PASS] as const;

const BASE_SEGMENT: Segment = {
  app: "dolibarr",
  locale: "en_US",
  level: "medium",
  split: "development",
  task_type: "mutation",
};

function makeEvent(overrides: Partial<TraceEvent> & { spanId: string; kind: TraceEvent["kind"] }): TraceEvent {
  return {
    taskId: "task-1" as TaskId,
    parentSpanId: null,
    at: new Date("2026-01-01T10:00:00.000Z"),
    payload: {},
    ...overrides,
  };
}

function makeTrialReport(overrides: Partial<TrialReport> = {}): TrialReport {
  return {
    fixtureId: "fx-1",
    trialIndex: 0,
    segment: BASE_SEGMENT,
    file: "fx-1.json",
    taskId: "task-1",
    expectedStatus: "done",
    actualStatus: "done",
    elapsedMs: 1200,
    timedOut: false,
    verdict: "pass",
    checks: [
      { name: "status", outcome: "pass", detail: "ok" },
      { name: "secrets", outcome: "pass", detail: "clean" },
    ],
    summary: "Completed task",
    pollErrors: [],
    ...overrides,
  };
}

function makeLabel(overrides: Partial<HumanLabelRecord> & { id: string; traceId: string }): HumanLabelRecord {
  return {
    annotatorId: "alice",
    createdAt: "2026-01-01T10:00:00.000Z",
    ...overrides,
  };
}

function makeTaskSummary(
  fixtureId: string,
  segment: Segment,
  qualityTag: TaskQualityTag,
  pass1: number | null,
  passK: number | null,
): TaskReliabilitySummary {
  return {
    fixtureId,
    segment,
    nTotal: 5,
    nEvaluated: pass1 === null ? 0 : 5,
    nPasses: pass1 === null ? 0 : Math.round(pass1 * 5),
    nFails: pass1 === null ? 0 : 5 - Math.round(pass1 * 5),
    nNotEvaluated: pass1 === null ? 5 : 0,
    pass1,
    passK,
    insufficientValidTrials: passK === null,
    qualityTag,
  };
}

function makeSerializedReport(overrides: Partial<SerializedEvalReport> = {}): SerializedEvalReport {
  return {
    evalRunId: "run-base",
    generatedAt: "2026-01-01T00:00:00.000Z",
    mode: "reliability",
    preRegistration: {
      mode: "reliability",
      modeLabel: "reliability",
      emitsPassK: true,
      k: 3,
      n: 5,
      targetPassK: 0.8,
      trialOrder: "sequential",
      startedAt: "2026-01-01T00:00:00.000Z",
      configVersions: { prompt: "v1", model: "m1" },
    },
    warnings: [],
    counts: { pass: 3, fail: 2, not_evaluated: 0 },
    axes: [
      { axis: "status", pass: 4, fail: 1, not_evaluated: 0, passRate: 0.8 },
      { axis: "app_state", pass: 3, fail: 2, not_evaluated: 0, passRate: 0.6 },
    ],
    tasks: [
      makeTaskSummary("t1", BASE_SEGMENT, "hard_or_broken", 0, 0),
      makeTaskSummary("t2", BASE_SEGMENT, "reliable", 1, 1),
    ],
    segments: [
      {
        segmentKey: "app",
        value: "dolibarr",
        taskCount: 2,
        evaluatedTaskCount: 2,
        meetingTargetCount: 1,
        fractionMeetingTarget: 0.5,
        pass1Distribution: { min: 0, median: 0.5, max: 1 },
        passKDistribution: { min: 0, median: 0.5, max: 1 },
        failingTasks: ["t1"],
        flakyTasks: [],
      },
    ],
    trials: [],
    ...overrides,
  };
}

describe("buildTraceBundle and collectTraceBundle", () => {
  it("redacts secrets across every field and computes event summary stats", () => {
    const traces: TraceEvent[] = [
      makeEvent({
        spanId: "s1",
        kind: "observation",
        at: new Date("2026-01-01T10:00:05.000Z"),
        payload: { note: `header ${SECRET_TOKEN}`, password: SECRET_PASS },
      }),
      makeEvent({
        spanId: "s2",
        kind: "model_call",
        at: new Date("2026-01-01T10:00:00.000Z"),
        payload: { model: "openrouter/test" },
      }),
      makeEvent({
        spanId: "s3",
        kind: "observation",
        at: new Date("2026-01-01T10:00:02.500Z"),
        payload: {},
      }),
    ];

    const report = makeTrialReport({
      fixtureId: `fx-${SECRET_TOKEN}`,
      expectedStatus: `done-${SECRET_PASS}`,
      segment: { ...BASE_SEGMENT },
      taskId: `task-${SECRET_TOKEN}`,
      actualStatus: `failed-${SECRET_PASS}`,
      summary: `leaked ${SECRET_TOKEN} and ${SECRET_PASS}`,
      resetError: `reset failed with ${SECRET_PASS}`,
      checks: [
        { name: `status-${SECRET_TOKEN}`, outcome: "fail", detail: `bad ${SECRET_TOKEN}`, falseSuccess: true },
        { name: "secrets", outcome: "fail", detail: "leak" },
      ],
      pollErrors: [
        {
          disposition: "permanent",
          kind: "client_error",
          status: 401,
          message: `unauthorized ${SECRET_TOKEN}`,
        },
        {
          disposition: "transient",
          kind: "network",
          message: "reset",
        },
      ],
    });

    const bundle = buildTraceBundle({
      evalRunId: `eval-${SECRET_PASS}`,
      report,
      mode: "reliability",
      traces,
      configVersions: { prompt: `v1-${SECRET_TOKEN}` },
      secrets: [...SECRETS, "en_US"],
    });

    expect(bundle.evalRunId).toBe(`eval-${REDACTED}`);
    expect(bundle.fixtureId).toBe(`fx-${REDACTED}`);
    expect(bundle.expectedStatus).toBe(`done-${REDACTED}`);
    expect(String(bundle.segment.locale)).toBe(REDACTED);
    expect(bundle.trialIndex).toBe(0);
    expect(bundle.mode).toBe("reliability");
    expect(bundle.taskId).toBe(`task-${REDACTED}`);
    expect(bundle.actualStatus).toBe(`failed-${REDACTED}`);
    expect(bundle.summary).toBe(`leaked ${REDACTED} and ${REDACTED}`);
    expect(bundle.resetError).toBe(`reset failed with ${REDACTED}`);
    expect(bundle.configVersions).toEqual({ prompt: `v1-${REDACTED}` });
    expect(bundle.checks[0]).toEqual({
      name: `status-${REDACTED}`,
      outcome: "fail",
      detail: `bad ${REDACTED}`,
      falseSuccess: true,
    });
    expect(bundle.checks[1]).toEqual({
      name: "secrets",
      outcome: "fail",
      detail: "leak",
    });
    expect("falseSuccess" in (bundle.checks[1] as object)).toBe(false);
    expect(bundle.pollErrors[0]).toEqual({
      disposition: "permanent",
      kind: "client_error",
      status: 401,
      message: `unauthorized ${REDACTED}`,
    });
    expect("status" in (bundle.pollErrors[1] as object)).toBe(false);
    expect(bundle.eventCount).toBe(3);
    expect(bundle.eventKindCounts).toEqual({ model_call: 1, observation: 2 });
    expect(Object.keys(bundle.eventKindCounts)).toEqual(["model_call", "observation"]);
    expect(bundle.traceDurationMs).toBe(5000);
    expect(JSON.stringify(bundle.traces)).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(bundle.traces)).not.toContain(SECRET_PASS);
  });

  it("handles null taskId, zero or one event, and invalid dates safely", () => {
    const empty = buildTraceBundle({
      evalRunId: "e1",
      report: makeTrialReport({ taskId: null }),
      mode: "smoke",
      traces: [],
      secrets: SECRETS,
    });
    expect(empty.taskId).toBeNull();
    expect(empty.resetError).toBeUndefined();
    expect("configVersions" in empty).toBe(false);
    expect(empty.eventCount).toBe(0);
    expect(empty.eventKindCounts).toEqual({});
    expect(empty.traceDurationMs).toBe(0);

    const single = buildTraceBundle({
      evalRunId: "e1",
      report: makeTrialReport(),
      mode: "smoke",
      traces: [
        makeEvent({ spanId: "s1", kind: "action", at: new Date("2026-01-01T10:00:00.000Z") }),
        makeEvent({ spanId: "s2", kind: "error", at: new Date("invalid") }),
      ],
      secrets: SECRETS,
    });
    expect(single.traceDurationMs).toBe(0);
    expect(single.eventKindCounts).toEqual({ action: 1, error: 1 });

    const twoValid = buildTraceBundle({
      evalRunId: "e1",
      report: makeTrialReport(),
      mode: "smoke",
      traces: [
        makeEvent({ spanId: "s1", kind: "action", at: new Date("2026-01-01T10:00:00.000Z") }),
        makeEvent({ spanId: "s2", kind: "__proto__" as TraceEvent["kind"], at: new Date("2026-01-01T10:00:01.250Z") }),
      ],
      secrets: SECRETS,
    });
    expect(twoValid.traceDurationMs).toBe(1250);
    expect(Object.hasOwn(twoValid.eventKindCounts, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(twoValid.eventKindCounts, "__proto__")?.value).toBe(1);
    expect(Object.getPrototypeOf(twoValid.eventKindCounts)).toBe(Object.prototype);
  });

  it("collects traces from TraceSource only when rawTaskId is non-null", async () => {
    let calls = 0;
    const source: TraceSource = {
      async readByTaskId(taskId: string) {
        calls += 1;
        expect(taskId).toBe("raw-task-1");
        return [
          makeEvent({
            spanId: "s1",
            kind: "action",
            payload: { secret: SECRET_TOKEN },
          }),
        ];
      },
    };

    const skipped = await collectTraceBundle({
      traceSource: source,
      report: makeTrialReport({ taskId: null }),
      evalRunId: "e1",
      mode: "reliability",
      rawTaskId: null,
      secrets: SECRETS,
    });
    expect(calls).toBe(0);
    expect(skipped.eventCount).toBe(0);

    const collected = await collectTraceBundle({
      traceSource: source,
      report: makeTrialReport(),
      evalRunId: "e1",
      mode: "reliability",
      rawTaskId: "raw-task-1",
      configVersions: { prompt: "v1" },
      secrets: SECRETS,
    });
    expect(calls).toBe(1);
    expect(collected.eventCount).toBe(1);
    expect(collected.configVersions).toEqual({ prompt: "v1" });
    expect(JSON.stringify(collected.traces)).not.toContain(SECRET_TOKEN);
  });
});

describe("createEmptyTaxonomy and buildTaxonomyReport", () => {
  it("creates an empty taxonomy honoring the empty-start invariant", () => {
    const empty = createEmptyTaxonomy();
    expect(empty.source).toBe("none");
    expect(empty.pulledAt).toBe(new Date(0).toISOString());
    expect(empty.uniqueTraceCount).toBe(0);
    expect(empty.totalLabelCount).toBe(0);
    expect(empty.openCodes).toEqual([]);
    expect(empty.failureModes).toEqual([]);
    expect(empty.conflicts).toEqual([]);
    expect(empty.saturation).toEqual({
      uniqueTraceCount: 0,
      codedTraceCount: 0,
      milestones: DEFAULT_SATURATION_MILESTONES.map((target) => ({
        target,
        reached: false,
        remaining: target,
      })),
      curve: [],
      consecutiveZeroNewAtEnd: 0,
      saturated: false,
    });
    expect(DEFAULT_SATURATION_TAIL_TARGET).toBe(10);
  });

  it("aggregates open codes, failure modes, segments, exemplars, and conflicts deterministically", () => {
    const snapshot: LabelSnapshot = {
      source: "langfuse",
      pulledAt: "2026-01-02T00:00:00.000Z",
      labels: [
        makeLabel({
          id: "l1",
          traceId: "tr-b",
          taskId: "task-b",
          annotatorId: "alice",
          openCode: "  missed submit ",
          failureMode: "Wrong Submit Button!",
          gulf: "comprehension",
          createdAt: "2026-01-01T10:02:00.000Z",
          metadata: { segment: { app: "dolibarr", locale: "en_US" } },
        }),
        makeLabel({
          id: "l2",
          traceId: "tr-b",
          taskId: "task-b",
          annotatorId: "bob",
          openCode: "missed submit",
          failureMode: "wrong submit button",
          gulf: "comprehension",
          createdAt: "2026-01-01T10:01:00.000Z",
          metadata: { segment: { app: "dolibarr", locale: "en_US" } },
        }),
        makeLabel({
          id: "l3",
          traceId: "tr-a",
          taskId: "task-a",
          annotatorId: "alice",
          openCode: "stale screen",
          failureMode: "Stale Observation",
          gulf: "specification",
          createdAt: "2026-01-01T10:00:00.000Z",
          metadata: { segment: { app: "openemr", locale: "es_ES" } },
        }),
        makeLabel({
          id: "l4",
          traceId: "tr-a",
          taskId: "task-a",
          annotatorId: "bob",
          failureMode: "Wrong Submit Button",
          createdAt: "2026-01-01T10:00:30.000Z",
          metadata: { segment: { app: "openemr", locale: "es_ES" } },
        }),
      ],
    };

    const report = buildTaxonomyReport(snapshot, {
      milestones: [2, 10],
      saturationTailTarget: 1,
      traceUrlForId: (traceId) => `http://langfuse.local/trace/${traceId}`,
    });

    expect(report.source).toBe("langfuse");
    expect(report.pulledAt).toBe("2026-01-02T00:00:00.000Z");
    expect(report.uniqueTraceCount).toBe(2);
    expect(report.totalLabelCount).toBe(4);
    expect(report.openCodes).toEqual([
      { code: "missed submit", count: 1, traceIds: ["tr-b"] },
      { code: "stale screen", count: 1, traceIds: ["tr-a"] },
    ]);
    expect(report.failureModes).toEqual([
      {
        id: "wrong-submit-button",
        name: "Wrong Submit Button",
        gulf: "comprehension",
        count: 2,
        rate: 1,
        segmentCounts: {
          app: { dolibarr: 1, openemr: 1 },
          locale: { en_US: 1, es_ES: 1 },
        },
        exemplars: [
          { traceId: "tr-a", taskId: "task-a", traceUrl: "http://langfuse.local/trace/tr-a" },
          { traceId: "tr-b", taskId: "task-b", traceUrl: "http://langfuse.local/trace/tr-b" },
        ],
        linkedEvaluator: "none",
      },
      {
        id: "stale-observation",
        name: "Stale Observation",
        gulf: "specification",
        count: 1,
        rate: 0.5,
        segmentCounts: {
          app: { openemr: 1 },
          locale: { es_ES: 1 },
        },
        exemplars: [
          { traceId: "tr-a", taskId: "task-a", traceUrl: "http://langfuse.local/trace/tr-a" },
        ],
        linkedEvaluator: "none",
      },
    ]);
    expect(report.conflicts).toEqual([
      {
        traceId: "tr-a",
        annotatorIds: ["alice", "bob"],
        failureModes: ["stale-observation", "wrong-submit-button"],
      },
    ]);
    expect(report.saturation.curve).toEqual([
      {
        traceIndex: 1,
        traceId: "tr-a",
        newModes: ["stale-observation", "wrong-submit-button"],
        cumulativeModes: 2,
        consecutiveZeroNew: 0,
      },
      {
        traceIndex: 2,
        traceId: "tr-b",
        newModes: [],
        cumulativeModes: 2,
        consecutiveZeroNew: 1,
      },
    ]);
    expect(report.saturation.milestones).toEqual([
      { target: 2, reached: true, remaining: 0 },
      { target: 10, reached: false, remaining: 8 },
    ]);
    expect(report.saturation.consecutiveZeroNewAtEnd).toBe(1);
    expect(report.saturation.saturated).toBe(false);
  });

  it("marks saturated only when uniqueTraceCount >= 30 and tail >= saturationTailTarget", () => {
    const labels: HumanLabelRecord[] = [];
    for (let i = 0; i < 30; i += 1) {
      labels.push(
        makeLabel({
          id: `l-${i}`,
          traceId: `tr-${String(i).padStart(2, "0")}`,
          failureMode: i < 20 ? "Known Mode" : "Known Mode",
          gulf: "generalization",
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString(),
        }),
      );
    }
    const sat = buildTaxonomyReport({ source: "local", pulledAt: "2026-01-01T01:00:00Z", labels });
    expect(sat.saturation.uniqueTraceCount).toBe(30);
    expect(sat.saturation.consecutiveZeroNewAtEnd).toBe(29);
    expect(sat.saturation.saturated).toBe(true);
    expect(sat.saturation.milestones).toEqual([
      { target: 30, reached: true, remaining: 0 },
      { target: 50, reached: false, remaining: 20 },
      { target: 100, reached: false, remaining: 70 },
    ]);

    const short = buildTaxonomyReport({
      source: "local",
      pulledAt: "2026-01-01T01:00:00Z",
      labels: labels.slice(0, 29),
    });
    expect(short.saturation.uniqueTraceCount).toBe(29);
    expect(short.saturation.consecutiveZeroNewAtEnd).toBe(28);
    expect(short.saturation.saturated).toBe(false);

    const freshTail = buildTaxonomyReport(
      {
        source: "local",
        pulledAt: "2026-01-01T01:00:00Z",
        labels: [
          ...labels.slice(0, 21),
          ...labels.slice(21, 30).map((label, idx) =>
            idx === 8 ? { ...label, failureMode: "Brand New Mode" } : label,
          ),
        ],
      },
      { saturationTailTarget: 1 },
    );
    expect(freshTail.saturation.uniqueTraceCount).toBe(30);
    expect(freshTail.saturation.consecutiveZeroNewAtEnd).toBe(0);
    expect(freshTail.saturation.saturated).toBe(false);

    const exactTail = buildTaxonomyReport(
      {
        source: "local",
        pulledAt: "2026-01-01T01:00:00Z",
        labels: [
          ...labels.slice(0, 20),
          { ...labels[20]!, failureMode: "Second Mode" },
          ...labels.slice(21, 30),
        ],
      },
      { saturationTailTarget: 9 },
    );
    expect(exactTail.saturation.consecutiveZeroNewAtEnd).toBe(9);
    expect(exactTail.saturation.saturated).toBe(true);
  });

  it("does not report conflict when annotators agree or only one annotator labels", () => {
    const report = buildTaxonomyReport({
      source: "local",
      pulledAt: "2026-01-01T00:00:00.000Z",
      labels: [
        makeLabel({ id: "l1", traceId: "tr-1", annotatorId: "a", failureMode: "Mode X", gulf: "comprehension" }),
        makeLabel({ id: "l2", traceId: "tr-1", annotatorId: "a", failureMode: "Mode Y", gulf: "specification" }),
        makeLabel({ id: "l3", traceId: "tr-2", annotatorId: "a", failureMode: "Mode X", gulf: "comprehension" }),
        makeLabel({ id: "l4", traceId: "tr-2", annotatorId: "b", failureMode: "Mode X", gulf: "comprehension" }),
      ],
    });
    expect(report.conflicts).toEqual([]);
  });

  it("rejects invalid gulf tags, conflicting gulf tags, missing gulf tags, bad timestamps, and bad options", () => {
    expect(() =>
      buildTaxonomyReport({
        source: "local",
        pulledAt: "2026-01-01T00:00:00Z",
        labels: [makeLabel({ id: "l1", traceId: "tr-1", gulf: "bogus" as never })],
      }),
    ).toThrow(/invalid gulf tag/i);

    expect(() =>
      buildTaxonomyReport({
        source: "local",
        pulledAt: "2026-01-01T00:00:00Z",
        labels: [
          makeLabel({ id: "l1", traceId: "tr-1", failureMode: "Mode A", gulf: "comprehension" }),
          makeLabel({ id: "l2", traceId: "tr-2", failureMode: "mode-a", gulf: "generalization" }),
        ],
      }),
    ).toThrow(/Conflicting gulf tags/i);

    expect(() =>
      buildTaxonomyReport({
        source: "local",
        pulledAt: "2026-01-01T00:00:00Z",
        labels: [makeLabel({ id: "l1", traceId: "tr-1", failureMode: "Mode A" })],
      }),
    ).toThrow(/missing a gulf tag/i);

    expect(() =>
      buildTaxonomyReport({
        source: "local",
        pulledAt: "2026-01-01T00:00:00Z",
        labels: [makeLabel({ id: "l1", traceId: "tr-1", failureMode: "!!!" , gulf: "comprehension" })],
      }),
    ).toThrow(/Invalid failure mode name/i);

    expect(() =>
      buildTaxonomyReport({
        source: "local",
        pulledAt: "2026-01-01T00:00:00Z",
        labels: [makeLabel({ id: "l1", traceId: "   " })],
      }),
    ).toThrow(/traceId/i);

    expect(() =>
      buildTaxonomyReport({
        source: "local",
        pulledAt: "2026-01-01T00:00:00Z",
        labels: [makeLabel({ id: "l1", traceId: "tr-1", annotatorId: " " })],
      }),
    ).toThrow(/annotatorId/i);

    expect(() =>
      buildTaxonomyReport({
        source: "local",
        pulledAt: "2026-01-01T00:00:00Z",
        labels: [makeLabel({ id: "l1", traceId: "tr-1", createdAt: "not-a-date" })],
      }),
    ).toThrow(/invalid createdAt/i);

    expect(() =>
      buildTaxonomyReport({ source: "local", pulledAt: "2026-01-01T00:00:00Z", labels: [] }, { milestones: [] }),
    ).toThrow(/milestones/i);

    expect(() =>
      buildTaxonomyReport({ source: "local", pulledAt: "2026-01-01T00:00:00Z", labels: [] }, { milestones: [0] }),
    ).toThrow(/positive integer/i);

    expect(() =>
      buildTaxonomyReport(
        { source: "local", pulledAt: "2026-01-01T00:00:00Z", labels: [] },
        { saturationTailTarget: 1.5 },
      ),
    ).toThrow(/saturationTailTarget/i);
  });

  it("ignores non-string or blank segment metadata and tie-breaks traces by traceId", () => {
    const report = buildTaxonomyReport({
      source: "local",
      pulledAt: "2026-01-01T00:00:00Z",
      labels: [
        makeLabel({
          id: "l1",
          traceId: "tr-2",
          failureMode: "Mode X",
          gulf: "comprehension",
          createdAt: "2026-01-01T10:00:00.000Z",
          metadata: { segment: ["bad"] },
        }),
        makeLabel({
          id: "l2",
          traceId: "tr-1",
          failureMode: "Mode X",
          gulf: "comprehension",
          createdAt: "2026-01-01T10:00:00.000Z",
          metadata: { segment: { app: "dolibarr", bad: 123, blank: "   " } },
        }),
      ],
    });
    expect(report.saturation.curve.map((point) => point.traceId)).toEqual(["tr-1", "tr-2"]);
    expect(report.failureModes[0]?.segmentCounts).toEqual({ app: { dolibarr: 1 } });
  });

  it("never marks uncoded traces as saturated and handles __proto__, trimming, determinism, and milestones safely", () => {
    const uncoded: HumanLabelRecord[] = Array.from({ length: 30 }, (_, i) =>
      makeLabel({
        id: `u-${i}`,
        traceId: `u-tr-${i}`,
        openCode: "needs review",
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString(),
      }),
    );
    const uncodedReport = buildTaxonomyReport({ source: "local", pulledAt: "2026-01-01T01:00:00Z", labels: uncoded });
    expect(uncodedReport.uniqueTraceCount).toBe(30);
    expect(uncodedReport.saturation.codedTraceCount).toBe(0);
    expect(uncodedReport.failureModes).toEqual([]);
    expect(uncodedReport.saturation.consecutiveZeroNewAtEnd).toBe(0);
    expect(uncodedReport.saturation.saturated).toBe(false);

    const protoSegment = JSON.parse('{"__proto__":{"__proto__":"__proto__","app":"dolibarr"}}') as Record<string, unknown>;
    const lEarly = makeLabel({
      id: "a",
      traceId: "  tr-x ",
      annotatorId: " alice ",
      taskId: " task-1 ",
      failureMode: "Alpha Mode",
      gulf: "comprehension",
      createdAt: "2026-01-01T10:00:00.000Z",
      metadata: { segment: Object.getOwnPropertyDescriptor(protoSegment, "__proto__")?.value },
    });
    const lLate = makeLabel({
      id: "b",
      traceId: "tr-x",
      annotatorId: "alice",
      taskId: "task-2",
      failureMode: "alpha mode!",
      gulf: "comprehension",
      createdAt: "2026-01-01T10:01:00.000Z",
      metadata: { segment: { zeta: "z", alpha: "a" } },
    });
    const r1 = buildTaxonomyReport(
      { source: "local", pulledAt: "2026-01-01T02:00:00Z", labels: [lEarly, lLate] },
      { milestones: [10, 2, 10] },
    );
    const r2 = buildTaxonomyReport(
      { source: "local", pulledAt: "2026-01-01T02:00:00Z", labels: [lLate, lEarly] },
      { milestones: [10, 2, 10] },
    );
    expect(r1).toEqual(r2);
    expect(r1.uniqueTraceCount).toBe(1);
    expect(r1.failureModes[0]?.name).toBe("Alpha Mode");
    expect(r1.failureModes[0]?.exemplars[0]?.taskId).toBe("task-1");
    expect(r1.saturation.milestones.map((m) => m.target)).toEqual([2, 10]);
    const segCounts = r1.failureModes[0]!.segmentCounts;
    expect(Object.keys(segCounts)).toEqual(["__proto__", "alpha", "app", "zeta"]);
    expect(segCounts.app).toEqual({ dolibarr: 1 });
    expect(Object.hasOwn(segCounts, "__proto__")).toBe(true);
    const protoInner = Object.getOwnPropertyDescriptor(segCounts, "__proto__")?.value as Record<string, number>;
    expect(Object.getPrototypeOf(protoInner)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(protoInner, "__proto__")?.value).toBe(1);
  });
});

describe("compareSingleLever", () => {
  const validLever: SingleLeverSpec = {
    leverType: "prompt",
    leverDescription: "Clarify submit confirmation",
    changedVersions: { prompt: { before: "v1", after: "v2" } },
  };

  it("computes per-axis, per-segment, and per-failure-mode deltas with no composite score", () => {
    const baseline = makeSerializedReport();
    const after = makeSerializedReport({
      evalRunId: "run-after",
      preRegistration: {
        ...baseline.preRegistration,
        configVersions: { prompt: "v2", model: "m1" },
      },
      axes: [
        { axis: "status", pass: 5, fail: 0, not_evaluated: 0, passRate: 1 },
        { axis: "app_state", pass: 4, fail: 1, not_evaluated: 0, passRate: 0.8 },
        { axis: "answer", pass: 0, fail: 0, not_evaluated: 1, passRate: null },
      ],
      tasks: [
        makeTaskSummary("t1", BASE_SEGMENT, "reliable", 1, 1),
        makeTaskSummary("t2", BASE_SEGMENT, "high_variance", 0.6, 0.2),
        makeTaskSummary("t3", BASE_SEGMENT, "hard_or_broken", 0, 0),
      ],
      segments: [
        {
          segmentKey: "app",
          value: "dolibarr",
          taskCount: 3,
          evaluatedTaskCount: 3,
          meetingTargetCount: 1,
          fractionMeetingTarget: 1 / 3,
          pass1Distribution: { min: 0, median: 0.6, max: 1 },
          passKDistribution: { min: 0, median: 0.2, max: 1 },
          failingTasks: ["t3"],
          flakyTasks: ["t2"],
        },
      ],
    });

    const baselineTaxonomy = buildTaxonomyReport({
      source: "local",
      pulledAt: "2026-01-01T00:00:00Z",
      labels: [
        makeLabel({ id: "l1", traceId: "tr-1", failureMode: "Wrong Click", gulf: "comprehension" }),
        makeLabel({ id: "l2", traceId: "tr-2", failureMode: "Timeout Loop", gulf: "specification" }),
      ],
    });
    const afterTaxonomy = buildTaxonomyReport({
      source: "local",
      pulledAt: "2026-01-02T00:00:00Z",
      labels: [
        makeLabel({ id: "l1", traceId: "tr-1", failureMode: "Timeout Loop", gulf: "specification" }),
        makeLabel({ id: "l2", traceId: "tr-2", failureMode: "New Mode", gulf: "generalization" }),
      ],
    });

    const comparison = compareSingleLever({
      baseline,
      after,
      lever: validLever,
      baselineTaxonomy,
      afterTaxonomy,
    });

    expect("overallScore" in (comparison as object)).toBe(false);
    expect("compositeScore" in (comparison as object)).toBe(false);
    expect(comparison.baselineRunId).toBe("run-base");
    expect(comparison.afterRunId).toBe("run-after");
    expect(comparison.mode).toBe("reliability");
    expect(comparison.axisDeltas).toEqual([
      {
        axis: "answer",
        passRateBefore: null,
        passRateAfter: null,
        delta: null,
        passCountDelta: 0,
        failCountDelta: 0,
        notEvaluatedCountDelta: 1,
      },
      {
        axis: "app_state",
        passRateBefore: 0.6,
        passRateAfter: 0.8,
        delta: expect.closeTo(0.2, 10),
        passCountDelta: 1,
        failCountDelta: -1,
        notEvaluatedCountDelta: 0,
      },
      {
        axis: "status",
        passRateBefore: 0.8,
        passRateAfter: 1,
        delta: expect.closeTo(0.2, 10),
        passCountDelta: 1,
        failCountDelta: -1,
        notEvaluatedCountDelta: 0,
      },
    ]);
    expect(comparison.segmentDeltas).toEqual([
      {
        key: "app:dolibarr",
        segmentKey: "app",
        value: "dolibarr",
        fractionMeetingTargetBefore: 0.5,
        fractionMeetingTargetAfter: 1 / 3,
        fractionMeetingTargetDelta: expect.closeTo(1 / 3 - 0.5, 10),
        medianPass1Before: 0.5,
        medianPass1After: 0.6,
        medianPass1Delta: expect.closeTo(0.1, 10),
        medianPassKBefore: 0.5,
        medianPassKAfter: 0.2,
        medianPassKDelta: expect.closeTo(-0.3, 10),
        newlyFailingTasks: [],
        newlyFlakyTasks: ["t2"],
        recoveredTasks: ["t1"],
      },
    ]);
    expect(comparison.failureModeDeltas).toEqual([
      {
        id: "new-mode",
        name: "New Mode",
        gulf: "generalization",
        countBefore: 0,
        countAfter: 1,
        countDelta: 1,
        rateBefore: 0,
        rateAfter: 0.5,
        rateDelta: 0.5,
      },
      {
        id: "timeout-loop",
        name: "Timeout Loop",
        gulf: "specification",
        countBefore: 1,
        countAfter: 1,
        countDelta: 0,
        rateBefore: 0.5,
        rateAfter: 0.5,
        rateDelta: 0,
      },
      {
        id: "wrong-click",
        name: "Wrong Click",
        gulf: "comprehension",
        countBefore: 1,
        countAfter: 0,
        countDelta: -1,
        rateBefore: 0.5,
        rateAfter: 0,
        rateDelta: -0.5,
      },
    ]);
  });

  it("tracks newlyFailingTasks and suppresses medianPassK when either run lacks emitsPassK", () => {
    const baseline = makeSerializedReport({
      mode: "smoke",
      preRegistration: {
        ...makeSerializedReport().preRegistration,
        mode: "smoke",
        emitsPassK: false,
      },
      tasks: [makeTaskSummary("t1", BASE_SEGMENT, "reliable", 1, null)],
    });
    const after = makeSerializedReport({
      mode: "smoke",
      preRegistration: {
        ...makeSerializedReport().preRegistration,
        mode: "smoke",
        emitsPassK: false,
        configVersions: { prompt: "v2", model: "m1" },
      },
      tasks: [makeTaskSummary("t1", BASE_SEGMENT, "hard_or_broken", 0, null)],
    });

    const comparison = compareSingleLever({ baseline, after, lever: validLever });
    expect(comparison.segmentDeltas[0]?.medianPassKBefore).toBeNull();
    expect(comparison.segmentDeltas[0]?.medianPassKAfter).toBeNull();
    expect(comparison.segmentDeltas[0]?.medianPassKDelta).toBeNull();
    expect(comparison.segmentDeltas[0]?.newlyFailingTasks).toEqual(["t1"]);
    expect(comparison.failureModeDeltas).toBeUndefined();
  });

  it("rejects invalid levers, mode mismatch, undeclared drift, contradictions, and taxonomy gulf conflicts", () => {
    const baseline = makeSerializedReport();
    const after = makeSerializedReport({
      preRegistration: {
        ...baseline.preRegistration,
        configVersions: { prompt: "v2", model: "m1" },
      },
    });

    expect(() =>
      compareSingleLever({
        baseline,
        after,
        lever: { ...validLever, leverType: "magic" as never },
      }),
    ).toThrow(/Invalid leverType/i);

    expect(() =>
      compareSingleLever({
        baseline,
        after,
        lever: { ...validLever, leverDescription: "  " },
      }),
    ).toThrow(/leverDescription/i);

    expect(() =>
      compareSingleLever({
        baseline,
        after,
        lever: { ...validLever, changedVersions: {} },
      }),
    ).toThrow(/at least one/i);

    expect(() =>
      compareSingleLever({
        baseline,
        after,
        lever: { ...validLever, changedVersions: { prompt: { before: "v1", after: "v1" } } },
      }),
    ).toThrow(/must differ/i);

    expect(() =>
      compareSingleLever({
        baseline,
        after,
        lever: { ...validLever, changedVersions: { prompt: { before: " ", after: "v2" } } },
      }),
    ).toThrow(/non-empty before and after/i);

    expect(() =>
      compareSingleLever({
        baseline,
        after: { ...after, mode: "smoke" },
        lever: validLever,
      }),
    ).toThrow(/different modes/i);

    const drifted = makeSerializedReport({
      preRegistration: {
        ...baseline.preRegistration,
        configVersions: { prompt: "v2", model: "m2" },
      },
    });
    expect(() => compareSingleLever({ baseline, after: drifted, lever: validLever })).toThrow(
      /Undeclared configVersions drift.*model/i,
    );

    expect(() =>
      compareSingleLever({
        baseline,
        after,
        lever: { ...validLever, changedVersions: { prompt: { before: "v0", after: "v2" } } },
      }),
    ).toThrow(/contradicts baseline configVersions/i);

    expect(() =>
      compareSingleLever({
        baseline,
        after,
        lever: { ...validLever, changedVersions: { prompt: { before: "v1", after: "v3" } } },
      }),
    ).toThrow(/contradicts after configVersions/i);

    const t1 = buildTaxonomyReport({
      source: "local",
      pulledAt: "2026-01-01T00:00:00Z",
      labels: [makeLabel({ id: "l1", traceId: "tr-1", failureMode: "Drift", gulf: "comprehension" })],
    });
    const t2 = buildTaxonomyReport({
      source: "local",
      pulledAt: "2026-01-02T00:00:00Z",
      labels: [makeLabel({ id: "l1", traceId: "tr-1", failureMode: "Drift", gulf: "generalization" })],
    });
    expect(() =>
      compareSingleLever({ baseline, after, lever: validLever, baselineTaxonomy: t1, afterTaxonomy: t2 }),
    ).toThrow(/Conflicting gulf tags/i);

    expect(() =>
      compareSingleLever({ baseline, after, lever: validLever, baselineTaxonomy: t1 }),
    ).toThrow(/both be provided or both be omitted/i);

    expect(() =>
      compareSingleLever({ baseline, after, lever: validLever, afterTaxonomy: t2 }),
    ).toThrow(/both be provided or both be omitted/i);

    expect(() =>
      compareSingleLever({
        baseline,
        after,
        lever: { ...validLever, changedVersions: { "  ": { before: "v1", after: "v2" } } },
      }),
    ).toThrow(/keys must be non-empty/i);

    const missingConfig = makeSerializedReport({
      preRegistration: { ...baseline.preRegistration, configVersions: { model: "m1" } },
    });
    expect(() => compareSingleLever({ baseline: missingConfig, after, lever: validLever })).toThrow(
      /contradicts baseline configVersions.*missing/i,
    );
    expect(() => compareSingleLever({ baseline, after: missingConfig, lever: validLever })).toThrow(
      /contradicts after configVersions.*missing/i,
    );

    expect(() =>
      compareSingleLever({
        baseline,
        after,
        lever: { ...validLever, changedVersions: { constructor: { before: "v1", after: "v2" } } },
      }),
    ).toThrow(/contradicts baseline configVersions.*missing/i);

    const protoAfter = makeSerializedReport({
      preRegistration: {
        ...baseline.preRegistration,
        configVersions: { prompt: "v2", model: "m1", toString: "custom" },
      },
    });
    expect(() => compareSingleLever({ baseline, after: protoAfter, lever: validLever })).toThrow(
      /Undeclared configVersions drift.*toString/i,
    );
  });

  it("supports all lever types, emitsPassK mismatch, recovery tags, and ignores insufficient_trials transitions", () => {
    const base = makeSerializedReport({
      tasks: [
        makeTaskSummary("t-flaky", BASE_SEGMENT, "high_variance", 0.5, 0.2),
        makeTaskSummary("t-below", BASE_SEGMENT, "below_target", 0.6, 0.5),
        makeTaskSummary("t-insuff", BASE_SEGMENT, "insufficient_trials", null, null),
        makeTaskSummary("t-hard", BASE_SEGMENT, "hard_or_broken", 0, 0),
      ],
    });
    const after = makeSerializedReport({
      evalRunId: "run-after",
      preRegistration: {
        ...base.preRegistration,
        emitsPassK: false,
        configVersions: { prompt: "v2", model: "m1" },
      },
      tasks: [
        makeTaskSummary("t-flaky", BASE_SEGMENT, "reliable", 1, 1),
        makeTaskSummary("t-below", BASE_SEGMENT, "reliable", 1, 1),
        makeTaskSummary("t-insuff", BASE_SEGMENT, "hard_or_broken", 0, 0),
        makeTaskSummary("t-hard", BASE_SEGMENT, "high_variance", 0.4, 0.1),
      ],
    });

    for (const leverType of ["architecture", "model", "fine_tune"] as const) {
      const result = compareSingleLever({
        baseline: base,
        after,
        lever: { ...validLever, leverType },
      });
      expect(result.lever.leverType).toBe(leverType);
      expect(result.segmentDeltas[0]?.medianPassKBefore).toBeNull();
      expect(result.segmentDeltas[0]?.medianPassKAfter).toBeNull();
      expect(result.segmentDeltas[0]?.recoveredTasks).toEqual(["t-below", "t-flaky"]);
      expect(result.segmentDeltas[0]?.newlyFailingTasks).toEqual([]);
      expect(result.segmentDeltas[0]?.newlyFlakyTasks).toEqual([]);
    }
  });
});
