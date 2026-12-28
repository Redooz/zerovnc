import { describe, expect, test } from "bun:test";
import type { TraceEvent } from "../../src/domain/execution/types.ts";
import {
  PracticeFixtureSchema,
  type AgentSubmission,
  type LoadedFixture,
} from "../../evals/fixtures/schema.ts";
import type { AppStateEvidence } from "../../evals/graders/app-state.ts";
import type { AgentOutcome } from "../../evals/graders/index.ts";
import type {
  AgentClient,
  AgentHealth,
  DesktopControl,
  DesktopResetOptions,
  EvalTelemetryBundle,
  EvalTelemetrySink,
  TraceSource,
} from "../../evals/ports.ts";
import {
  classifyPollError,
  EvalHttpError,
  EvalSchemaError,
} from "../../evals/runner/poll-errors.ts";
import {
  combinations,
  computeDistribution,
  computeSegmentSummaries,
  computeTaskReliability,
} from "../../evals/runner/reliability.ts";
import {
  formatEvalReportJson,
  serializeEvalReport,
  summarizeByAxis,
  validateSemanticAxisReporting,
} from "../../evals/runner/report.ts";
import {
  CHALLENGE_POLL_MS,
  CHALLENGE_TASK_LIMIT_MS,
  DEFAULT_RELIABILITY_PROFILE,
  runEvaluation,
} from "../../evals/runner/runner.ts";

const SECRET = "pw-desktop-secret-9988";
const ACCESS = { url: "wss://desktop.example/websockify", password: SECRET };
const OK_EVIDENCE: AppStateEvidence = {
  kind: "checked",
  pass: true,
  checks: [{ name: "expected_changes", ok: true }],
};

function loaded(id: string, overrides: Record<string, unknown> = {}): LoadedFixture {
  const raw = {
    id,
    app: "dolibarr",
    locale: "en_US",
    level: "easy",
    split: "development",
    task_type: "query",
    instruction: `Run task ${id}`,
    expected_status: "done",
    expected_answer: "45",
    expected_diff: [],
    ...overrides,
  };
  return { fixture: PracticeFixtureSchema.parse(raw), raw, file: `${id}.json` };
}

function fakeTime(initial = 1_000) {
  let t = initial;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

class RecordingDesktop implements DesktopControl {
  resets: (DesktopResetOptions | undefined)[] = [];
  checks = 0;
  constructor(
    private readonly evidence: AppStateEvidence | ((raw: unknown) => AppStateEvidence) = OK_EVIDENCE,
    private readonly failReset?: (callIndex: number) => Error | undefined,
  ) {}

  async reset(options?: DesktopResetOptions): Promise<void> {
    const err = this.failReset?.(this.resets.length);
    this.resets.push(options);
    if (err) throw err;
  }

  async check(practice: unknown): Promise<AppStateEvidence> {
    this.checks += 1;
    return typeof this.evidence === "function" ? this.evidence(practice) : this.evidence;
  }
}

describe("poll error classification (Issue #18)", () => {
  test("classifies transient HTTP 429 and 5xx errors", () => {
    expect(classifyPollError(new EvalHttpError(429, "rate limited"))).toEqual({
      disposition: "transient",
      kind: "rate_limited",
      status: 429,
      message: "rate limited",
    });
    expect(classifyPollError(new EvalHttpError(500, "internal"))).toEqual({
      disposition: "transient",
      kind: "server_error",
      status: 500,
      message: "internal",
    });
    expect(classifyPollError(new EvalHttpError(599, "gateway"))).toEqual({
      disposition: "transient",
      kind: "server_error",
      status: 599,
      message: "gateway",
    });
  });

  test("classifies permanent HTTP 4xx errors (except 429) and non-4xx/5xx statuses", () => {
    for (const status of [400, 401, 403, 404, 422, 499]) {
      expect(classifyPollError(new EvalHttpError(status, `http ${status}`))).toEqual({
        disposition: "permanent",
        kind: "client_error",
        status,
        message: `http ${status}`,
      });
    }
    expect(classifyPollError(new EvalHttpError(302, "redirect"))).toEqual({
      disposition: "permanent",
      kind: "unknown",
      status: 302,
      message: "redirect",
    });
  });

  test("classifies schema and syntax errors as permanent", () => {
    expect(classifyPollError(new EvalSchemaError("invalid_json", "unexpected token"))).toEqual({
      disposition: "permanent",
      kind: "invalid_json",
      message: "unexpected token",
    });
    expect(classifyPollError(new EvalSchemaError("schema_mismatch", "missing status"))).toEqual({
      disposition: "permanent",
      kind: "schema_mismatch",
      message: "missing status",
    });
    expect(classifyPollError(new SyntaxError("bad json"))).toEqual({
      disposition: "permanent",
      kind: "invalid_json",
      message: "bad json",
    });
  });

  test("classifies timeout, abort, TypeError, and network error codes as transient", () => {
    const timeoutErr = new Error("timed out");
    timeoutErr.name = "TimeoutError";
    expect(classifyPollError(timeoutErr).disposition).toBe("transient");
    expect(classifyPollError(timeoutErr).kind).toBe("timeout");

    const abortErr = new Error("aborted");
    abortErr.name = "AbortError";
    expect(classifyPollError(abortErr).kind).toBe("timeout");

    expect(classifyPollError(new TypeError("fetch failed"))).toEqual({
      disposition: "transient",
      kind: "network",
      message: "fetch failed",
    });
    expect(classifyPollError(new TypeError("Failed to fetch")).disposition).toBe("transient");
    expect(classifyPollError(new TypeError("NetworkError when attempting to fetch")).disposition).toBe("transient");
    expect(classifyPollError(new TypeError("Load failed")).disposition).toBe("transient");
    expect(classifyPollError(Object.assign(new TypeError("custom"), { code: "ECONNRESET" })).disposition).toBe(
      "transient",
    );
    expect(classifyPollError(new TypeError("Invalid URL"))).toEqual({
      disposition: "permanent",
      kind: "unknown",
      message: "Invalid URL",
    });
    expect(classifyPollError(new TypeError("Cannot read properties of null"))).toEqual({
      disposition: "permanent",
      kind: "unknown",
      message: "Cannot read properties of null",
    });

    const resetErr = Object.assign(new Error("reset by peer"), { code: "ECONNRESET" });
    expect(classifyPollError(resetErr)).toEqual({
      disposition: "transient",
      kind: "network",
      message: "reset by peer",
    });

    const wrappedErr = new Error("wrapped", {
      cause: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
    });
    expect(classifyPollError(wrappedErr).disposition).toBe("transient");
    expect(classifyPollError(wrappedErr).kind).toBe("network");

    const unknownCodeErr = Object.assign(new Error("bad arg"), { code: "ERR_UNKNOWN" });
    expect(classifyPollError(unknownCodeErr)).toEqual({
      disposition: "permanent",
      kind: "unknown",
      message: "bad arg",
    });

    const numericCodeErr = Object.assign(new Error("numeric code"), { code: 42 });
    expect(classifyPollError(numericCodeErr).disposition).toBe("permanent");

    const nonErrorCause = new Error("string cause", { cause: "plain text" });
    expect(classifyPollError(nonErrorCause).disposition).toBe("permanent");
  });

  test("defaults unknown errors conservatively to permanent and redacts secrets", () => {
    expect(classifyPollError(new Error(`boom ${SECRET}`), [SECRET])).toEqual({
      disposition: "permanent",
      kind: "unknown",
      message: "boom [REDACTED]",
    });
    expect(classifyPollError(`raw ${SECRET}`, [SECRET])).toEqual({
      disposition: "permanent",
      kind: "unknown",
      message: "raw [REDACTED]",
    });
  });
});

describe("reliability math", () => {
  test("computes exact combinations without overflow", () => {
    expect(combinations(5, 3)).toBe(10);
    expect(combinations(4, 3)).toBe(4);
    expect(combinations(5, 0)).toBe(1);
    expect(combinations(0, 0)).toBe(1);
    expect(combinations(5, 5)).toBe(1);
    expect(combinations(3, 5)).toBe(0);
    expect(combinations(-1, 2)).toBe(0);
    expect(combinations(5, -1)).toBe(0);
    expect(combinations(5.5, 2)).toBe(0);
    expect(combinations(5, 2.5)).toBe(0);
    expect(combinations(20, 10)).toBe(184_756);
  });

  test("computes exact pass^1, pass^k, insufficientValidTrials, and quality tags", () => {
    const seg = { app: "dolibarr", locale: "en_US", level: "easy", split: "development", task_type: "query" } as const;
    const profile = { k: 3, n: 5, targetPassK: 0.8 };

    const flaky = computeTaskReliability({
      fixtureId: "flaky",
      segment: seg,
      verdicts: ["pass", "pass", "pass", "pass", "fail"],
      profile,
      emitPassK: true,
    });
    expect(flaky.pass1).toBe(0.8);
    expect(flaky.passK).toBe(0.4);
    expect(flaky.insufficientValidTrials).toBe(false);
    expect(flaky.qualityTag).toBe("high_variance");

    const reliable = computeTaskReliability({
      fixtureId: "reliable",
      segment: seg,
      verdicts: ["pass", "pass", "pass", "pass", "pass"],
      profile,
      emitPassK: true,
    });
    expect(reliable.pass1).toBe(1);
    expect(reliable.passK).toBe(1);
    expect(reliable.qualityTag).toBe("reliable");

    const hard = computeTaskReliability({
      fixtureId: "hard",
      segment: seg,
      verdicts: ["fail", "fail", "fail", "fail", "fail"],
      profile,
      emitPassK: true,
    });
    expect(hard.pass1).toBe(0);
    expect(hard.passK).toBe(0);
    expect(hard.qualityTag).toBe("hard_or_broken");

    const belowTarget = computeTaskReliability({
      fixtureId: "below",
      segment: seg,
      verdicts: ["pass", "pass", "fail", "fail", "fail"],
      profile,
      emitPassK: true,
    });
    expect(belowTarget.pass1).toBe(0.4);
    expect(belowTarget.passK).toBe(0);
    expect(belowTarget.qualityTag).toBe("below_target");

    const insufficient = computeTaskReliability({
      fixtureId: "insuff",
      segment: seg,
      verdicts: ["pass", "pass", "not_evaluated", "not_evaluated", "not_evaluated"],
      profile,
      emitPassK: true,
    });
    expect(insufficient.nEvaluated).toBe(2);
    expect(insufficient.nNotEvaluated).toBe(3);
    expect(insufficient.pass1).toBe(1);
    expect(insufficient.passK).toBeNull();
    expect(insufficient.insufficientValidTrials).toBe(true);
    expect(insufficient.qualityTag).toBe("insufficient_trials");

    const noneEvaluated = computeTaskReliability({
      fixtureId: "none",
      segment: seg,
      verdicts: ["not_evaluated", "not_evaluated"],
      profile,
      emitPassK: true,
    });
    expect(noneEvaluated.pass1).toBeNull();
    expect(noneEvaluated.passK).toBeNull();
    expect(noneEvaluated.qualityTag).toBe("insufficient_trials");

    const boundaryHighVar = computeTaskReliability({
      fixtureId: "boundary",
      segment: seg,
      verdicts: ["pass", "pass", "pass", "fail", "fail"],
      profile,
      emitPassK: true,
    });
    expect(boundaryHighVar.pass1).toBe(0.6);
    expect(boundaryHighVar.passK).toBe(0.1);
    expect(boundaryHighVar.qualityTag).toBe("high_variance");

    const exactNineOfTen = computeTaskReliability({
      fixtureId: "exact-nine-of-ten",
      segment: seg,
      verdicts: [...Array.from({ length: 9 }, () => "pass" as const), "fail"],
      profile: { k: 2, n: 10, targetPassK: 0.8 },
      emitPassK: true,
    });
    expect(exactNineOfTen.passK).toBe(0.8);
    expect(exactNineOfTen.qualityTag).toBe("reliable");

    const exactFourOfSixK2 = computeTaskReliability({
      fixtureId: "exact-4-6-k2",
      segment: seg,
      verdicts: ["pass", "pass", "pass", "pass", "fail", "fail"],
      profile: { k: 2, n: 6, targetPassK: 0.8 },
      emitPassK: true,
    });
    expect(exactFourOfSixK2.passK).toBe(0.4);

    const exactFourOfSixK3 = computeTaskReliability({
      fixtureId: "exact-4-6-k3",
      segment: seg,
      verdicts: ["pass", "pass", "pass", "pass", "fail", "fail"],
      profile: { k: 3, n: 6, targetPassK: 0.8 },
      emitPassK: true,
    });
    expect(exactFourOfSixK3.passK).toBe(0.2);

    const exactElevenOfTwelve = computeTaskReliability({
      fixtureId: "exact-11-12-k6",
      segment: seg,
      verdicts: [...Array.from({ length: 11 }, () => "pass" as const), "fail"],
      profile: { k: 6, n: 12, targetPassK: 0.8 },
      emitPassK: true,
    });
    expect(exactElevenOfTwelve.passK).toBe(0.5);

    const exactTarget = computeTaskReliability({
      fixtureId: "exact-target",
      segment: seg,
      verdicts: ["pass", "pass", "pass", "fail"],
      profile: { k: 2, n: 4, targetPassK: 0.5 },
      emitPassK: true,
    });
    expect(exactTarget.passK).toBe(0.5);
    expect(exactTarget.qualityTag).toBe("reliable");

    const smokePass = computeTaskReliability({
      fixtureId: "smoke",
      segment: seg,
      verdicts: ["pass"],
      profile: { k: 1, n: 1, targetPassK: 1 },
      emitPassK: false,
    });
    expect(smokePass.passK).toBeNull();
    expect(smokePass.qualityTag).toBe("insufficient_trials");

    const smokeFail = computeTaskReliability({
      fixtureId: "smoke-fail",
      segment: seg,
      verdicts: ["fail"],
      profile: { k: 1, n: 1, targetPassK: 1 },
      emitPassK: false,
    });
    expect(smokeFail.pass1).toBe(0);
    expect(smokeFail.passK).toBeNull();
    expect(smokeFail.qualityTag).toBe("insufficient_trials");

    const largeAllPass = computeTaskReliability({
      fixtureId: "large-all-pass",
      segment: seg,
      verdicts: Array.from({ length: 1030 }, () => "pass" as const),
      profile: { k: 515, n: 1030, targetPassK: 0.8 },
      emitPassK: true,
    });
    expect(largeAllPass.passK).toBe(1);
    expect(largeAllPass.qualityTag).toBe("reliable");

    const largeOneFail = computeTaskReliability({
      fixtureId: "large-one-fail",
      segment: seg,
      verdicts: [...Array.from({ length: 1029 }, () => "pass" as const), "fail"],
      profile: { k: 515, n: 1030, targetPassK: 0.8 },
      emitPassK: true,
    });
    expect(largeOneFail.passK).toBe(0.5);
    expect(largeOneFail.qualityTag).toBe("high_variance");

    const largeTwoFails = computeTaskReliability({
      fixtureId: "large-two-fails",
      segment: seg,
      verdicts: [...Array.from({ length: 1028 }, () => "pass" as const), "fail", "fail"],
      profile: { k: 515, n: 1030, targetPassK: 0.8 },
      emitPassK: true,
    });
    expect(largeTwoFails.passK).toBe(257 / 1029);
    expect(largeTwoFails.qualityTag).toBe("high_variance");

    const hugeNonReducing = computeTaskReliability({
      fixtureId: "huge-non-reducing",
      segment: seg,
      verdicts: [
        ...Array.from({ length: 80 }, () => "pass" as const),
        ...Array.from({ length: 20 }, () => "fail" as const),
      ],
      profile: { k: 30, n: 100, targetPassK: 0.8 },
      emitPassK: true,
    });
    let expectedHuge = 1;
    for (let i = 0; i < 30; i += 1) {
      expectedHuge *= (80 - i) / (100 - i);
    }
    expect(hugeNonReducing.passK).toBeCloseTo(expectedHuge, 12);
    expect(hugeNonReducing.passK).toBeGreaterThan(0);
    expect(Number.isFinite(hugeNonReducing.passK)).toBe(true);
  });

  test("computeDistribution handles empty, odd, and even arrays", () => {
    expect(computeDistribution([])).toBeNull();
    expect(computeDistribution([0.9, 0.1, 0.5])).toEqual({ min: 0.1, median: 0.5, max: 0.9 });
    expect(computeDistribution([1, 0, 0.5, 0.75])).toEqual({ min: 0, median: 0.625, max: 1 });
  });

  test("segment summaries report distributions without averaging pass^1 and raising to k", () => {
    const profile = { k: 3, n: 5, targetPassK: 0.8 };
    const segEasy = { app: "dolibarr", locale: "en_US", level: "easy", split: "development", task_type: "query" } as const;
    const tasks = [
      computeTaskReliability({
        fixtureId: "T1",
        segment: segEasy,
        verdicts: ["pass", "pass", "pass", "pass", "pass"],
        profile,
        emitPassK: true,
      }),
      computeTaskReliability({
        fixtureId: "T2",
        segment: segEasy,
        verdicts: ["pass", "pass", "pass", "pass", "fail"],
        profile,
        emitPassK: true,
      }),
      computeTaskReliability({
        fixtureId: "T3",
        segment: segEasy,
        verdicts: ["fail", "fail", "fail", "fail", "fail"],
        profile,
        emitPassK: true,
      }),
    ];
    const segments = computeSegmentSummaries(tasks);
    const appSummary = segments.find((s) => s.segmentKey === "app" && s.value === "dolibarr");
    expect(appSummary).toBeDefined();
    expect(appSummary?.taskCount).toBe(3);
    expect(appSummary?.evaluatedTaskCount).toBe(3);
    expect(appSummary?.meetingTargetCount).toBe(1);
    expect(appSummary?.fractionMeetingTarget).toBeCloseTo(1 / 3);
    expect(appSummary?.pass1Distribution).toEqual({ min: 0, median: 0.8, max: 1 });
    expect(appSummary?.passKDistribution).toEqual({ min: 0, median: 0.4, max: 1 });
    expect(appSummary?.failingTasks).toEqual(["T3"]);
    expect(appSummary?.flakyTasks).toEqual(["T2"]);

    const unsorted = computeSegmentSummaries([
      computeTaskReliability({
        fixtureId: "S1",
        segment: { app: "openemr", locale: "es_ES", level: "hard", split: "held_out", task_type: "mutation" },
        verdicts: ["not_evaluated"],
        profile,
        emitPassK: true,
      }),
      computeTaskReliability({
        fixtureId: "S2",
        segment: { app: "dolibarr", locale: "en_US", level: "easy", split: "development", task_type: "query" },
        verdicts: ["pass", "pass", "pass"],
        profile,
        emitPassK: true,
      }),
    ]);
    const appEntries = unsorted.filter((s) => s.segmentKey === "app");
    expect(appEntries.map((s) => s.value)).toEqual(["dolibarr", "openemr"]);
    expect(appEntries[1]?.fractionMeetingTarget).toBeNull();
    expect(appEntries[1]?.pass1Distribution).toBeNull();
    expect(appEntries[1]?.passKDistribution).toBeNull();
  });
});

describe("runEvaluation coordinator (Seam 1)", () => {
  test("exports challenge timing and default reliability profile constants", () => {
    expect(CHALLENGE_TASK_LIMIT_MS).toBe(300_000);
    expect(CHALLENGE_POLL_MS).toBe(5_000);
    expect(DEFAULT_RELIABILITY_PROFILE).toEqual({ k: 3, n: 5, targetPassK: 0.8 });
  });

  test("validates pre-registration in reliability mode and warns when n === k", async () => {
    const time = fakeTime();
    const agent: AgentClient = {
      submit: async () => "t1",
      poll: async () => ({ status: "done", summary: "answer: 45" }),
    };
    const base = {
      fixtures: [loaded("F1")],
      agent,
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      sleep: time.sleep,
      now: time.now,
    };

    await expect(runEvaluation({ ...base, profile: { k: 0, n: 5, targetPassK: 0.8 } })).rejects.toThrow("k >= 1");
    await expect(runEvaluation({ ...base, profile: { k: 1.5, n: 5, targetPassK: 0.8 } })).rejects.toThrow("k >= 1");
    await expect(runEvaluation({ ...base, profile: { k: 3, n: 2, targetPassK: 0.8 } })).rejects.toThrow("n >= k");
    await expect(runEvaluation({ ...base, profile: { k: 3, n: 3.5, targetPassK: 0.8 } })).rejects.toThrow("n >= k");
    await expect(runEvaluation({ ...base, profile: { k: 3, n: 5, targetPassK: 0 } })).rejects.toThrow("targetPassK");
    await expect(runEvaluation({ ...base, profile: { k: 3, n: 5, targetPassK: 1.1 } })).rejects.toThrow("targetPassK");
    await expect(
      runEvaluation({ ...base, profile: { k: 3, n: 3, targetPassK: 0.8, nJustification: "   " } }),
    ).rejects.toThrow("nJustification");

    const exactOne = await runEvaluation({
      ...base,
      profile: { k: 1, n: 2, targetPassK: 1 },
    });
    expect(exactOne.evalRunId.length).toBeGreaterThan(0);
    expect(exactOne.preRegistration.targetPassK).toBe(1);
    expect(exactOne.warnings).toEqual([]);

    const equalNK = await runEvaluation({
      ...base,
      profile: { k: 2, n: 2, targetPassK: 0.8, nJustification: "quick sanity budget" },
      configVersions: { prompt: "v1" },
    });
    expect(equalNK.warnings).toEqual(["reliability profile sets n === k, which yields maximum variance"]);
    expect(equalNK.preRegistration.nJustification).toBe("quick sanity budget");
    expect(equalNK.preRegistration.configVersions).toEqual({ prompt: "v1" });
    expect(equalNK.tasks[0]?.passK).toBe(1);
  });

  test("smoke mode rejects n !== 1 and refuses to emit pass^k", async () => {
    const time = fakeTime();
    const agent: AgentClient = {
      submit: async () => "t1",
      poll: async () => ({ status: "done", summary: "answer: 45" }),
    };
    const base = {
      fixtures: [loaded("F1")],
      agent,
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke" as const,
      sleep: time.sleep,
      now: time.now,
    };

    await expect(runEvaluation({ ...base, profile: { n: 2 } })).rejects.toThrow("smoke mode requires n = 1");

    const report = await runEvaluation(base);
    expect(report.mode).toBe("smoke");
    expect(report.preRegistration.emitsPassK).toBe(false);
    expect(report.preRegistration.modeLabel).toContain("non-reliability");
    expect(report.trials.length).toBe(1);
    expect(report.tasks[0]?.passK).toBeNull();
  });

  test("learning mode allows LEARNING_ENABLED=true and refuses to emit pass^k", async () => {
    const time = fakeTime();
    const agent: AgentClient = {
      submit: async () => "t1",
      poll: async () => ({ status: "done", summary: "answer: 45" }),
      health: async (): Promise<AgentHealth> => ({ ok: true, learningEnabled: true }),
    };
    const report = await runEvaluation({
      fixtures: [loaded("F1")],
      agent,
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      mode: "learning",
      env: { LEARNING_ENABLED: "true" },
      profile: { n: 2, k: 1, targetPassK: 0.8, nJustification: "learning run" },
      sleep: time.sleep,
      now: time.now,
    });
    expect(report.mode).toBe("learning");
    expect(report.preRegistration.emitsPassK).toBe(false);
    expect(report.preRegistration.modeLabel).toContain("non-independent");
    expect(report.preRegistration.nJustification).toBe("learning run");
    expect(report.trials.length).toBe(2);
    expect(report.tasks[0]?.passK).toBeNull();

    const defaultLearning = await runEvaluation({
      fixtures: [loaded("F1")],
      agent,
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      mode: "learning",
      sleep: time.sleep,
      now: time.now,
    });
    expect(defaultLearning.trials.length).toBe(1);
    expect(defaultLearning.preRegistration.k).toBe(DEFAULT_RELIABILITY_PROFILE.k);

    await expect(
      runEvaluation({
        fixtures: [loaded("F1")],
        agent,
        desktop: new RecordingDesktop(),
        access: ACCESS,
        secrets: [SECRET],
        mode: "learning",
        profile: { k: 0, n: 1 },
        sleep: time.sleep,
        now: time.now,
      }),
    ).rejects.toThrow("k >= 1");

    await expect(
      runEvaluation({
        fixtures: [loaded("F1")],
        agent,
        desktop: new RecordingDesktop(),
        access: ACCESS,
        secrets: [SECRET],
        mode: "learning",
        profile: { k: 1, n: 0 },
        sleep: time.sleep,
        now: time.now,
      }),
    ).rejects.toThrow("n >= 1");

    await expect(
      runEvaluation({
        fixtures: [loaded("F1")],
        agent,
        desktop: new RecordingDesktop(),
        access: ACCESS,
        secrets: [SECRET],
        mode: "learning",
        profile: { k: 1, n: 1, targetPassK: 0 },
        sleep: time.sleep,
        now: time.now,
      }),
    ).rejects.toThrow("targetPassK");
  });

  test("reliability mode refuses LEARNING_ENABLED=true env or health learningEnabled=true", async () => {
    const time = fakeTime();
    const baseAgent: AgentClient = {
      submit: async () => "t1",
      poll: async () => ({ status: "done", summary: "answer: 45" }),
    };
    const base = {
      fixtures: [loaded("F1")],
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      sleep: time.sleep,
      now: time.now,
    };

    await expect(
      runEvaluation({ ...base, agent: baseAgent, env: { LEARNING_ENABLED: "true" } }),
    ).rejects.toThrow("LEARNING_ENABLED=true");

    await expect(
      runEvaluation({ ...base, agent: baseAgent, env: { LEARNING_ENABLED: " TRUE " } }),
    ).rejects.toThrow("LEARNING_ENABLED=true");

    await expect(
      runEvaluation({ ...base, agent: baseAgent, env: { LEARNING_ENABLED: "1" } }),
    ).rejects.toThrow("LEARNING_ENABLED=true");

    await expect(
      runEvaluation({
        ...base,
        agent: {
          ...baseAgent,
          health: async () => {
            throw new Error(`down token=${SECRET}`);
          },
        },
      }),
    ).rejects.toThrow("agent health check failed: down token=[REDACTED]");

    await expect(
      runEvaluation({
        ...base,
        agent: { ...baseAgent, health: async () => ({ ok: false, learningEnabled: false }) },
      }),
    ).rejects.toThrow("unhealthy agent");

    await expect(
      runEvaluation({
        ...base,
        agent: { ...baseAgent, health: async () => ({ ok: true, learningEnabled: true }) },
      }),
    ).rejects.toThrow("learningEnabled=true");

    const missingLearningFlag = await runEvaluation({
      ...base,
      profile: { k: 1, n: 1, targetPassK: 0.8, nJustification: "test" },
      agent: { ...baseAgent, health: async () => ({ ok: true }) },
    });
    expect(missingLearningFlag.warnings).toContain(
      "agent /health did not report learningEnabled; learning state could not be verified",
    );

    const okReport = await runEvaluation({
      ...base,
      profile: { k: 1, n: 1, targetPassK: 0.8, nJustification: "test" },
      agent: { ...baseAgent, health: async () => ({ ok: true, learningEnabled: false }) },
      env: { LEARNING_ENABLED: "false" },
    });
    expect(okReport.counts.pass).toBe(1);
    expect(okReport.warnings).toEqual(["reliability profile sets n === k, which yields maximum variance"]);
  });

  test("runs interleaved trial order, resets with locale/app, and strips hidden expectations", async () => {
    const time = fakeTime();
    const order: string[] = [];
    const submissions: AgentSubmission[] = [];
    const desktop = new RecordingDesktop();
    const agent: AgentClient = {
      submit: async (submission) => {
        submissions.push(submission);
        order.push(submission.instruction);
        return `task-${submissions.length}`;
      },
      poll: async () => ({ status: "done", summary: "answer: 45" }),
    };

    const report = await runEvaluation({
      fixtures: [
        loaded("A", { locale: "es_ES", app: "dolibarr" }),
        loaded("B", { locale: "en_US", app: "openemr" }),
      ],
      agent,
      desktop,
      access: ACCESS,
      secrets: [SECRET],
      trialOrder: "interleaved",
      profile: { k: 1, n: 2, targetPassK: 0.8 },
      sleep: time.sleep,
      now: time.now,
    });

    expect(order).toEqual(["Run task A", "Run task B", "Run task A", "Run task B"]);
    expect(desktop.resets).toEqual([
      { locale: "es_ES", app: "dolibarr" },
      { locale: "en_US", app: "openemr" },
      { locale: "es_ES", app: "dolibarr" },
      { locale: "en_US", app: "openemr" },
    ]);
    for (const submission of submissions) {
      expect(Object.keys(submission).sort()).toEqual(["desktop", "instruction"]);
    }
    expect(report.counts.pass).toBe(4);
  });

  test("retries transient poll errors and fails fast on permanent poll errors", async () => {
    const time = fakeTime();
    let transientAttempt = 0;
    const transientAgent: AgentClient = {
      submit: async () => "t-transient",
      poll: async () => {
        transientAttempt += 1;
        if (transientAttempt === 1) throw new EvalHttpError(503, `upstream ${SECRET}`);
        if (transientAttempt === 2) throw new TypeError("fetch failed");
        return { status: "done", summary: "answer: 45" };
      },
    };
    const transientReport = await runEvaluation({
      fixtures: [loaded("F1")],
      agent: transientAgent,
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke",
      pollIntervalMs: 1_000,
      sleep: time.sleep,
      now: time.now,
    });
    expect(transientReport.trials[0]?.verdict).toBe("pass");
    expect(transientReport.trials[0]?.pollErrors.length).toBe(2);
    expect(transientReport.trials[0]?.checks.find((c) => c.name === "execution")?.detail).toContain(
      "2 transient poll retry/retries",
    );
    expect(JSON.stringify(transientReport)).not.toContain(SECRET);

    let permanentPolls = 0;
    const permanentAgent: AgentClient = {
      submit: async () => "t-perm",
      poll: async () => {
        permanentPolls += 1;
        throw new EvalHttpError(404, `task missing ${SECRET}`);
      },
    };
    const permanentReport = await runEvaluation({
      fixtures: [loaded("F1")],
      agent: permanentAgent,
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke",
      pollIntervalMs: 5_000,
      deadlineMs: 300_000,
      sleep: time.sleep,
      now: time.now,
    });
    expect(permanentPolls).toBe(1);
    expect(permanentReport.trials[0]?.actualStatus).toBe("poll_error");
    expect(permanentReport.trials[0]?.timedOut).toBe(false);
    expect(permanentReport.trials[0]?.verdict).toBe("fail");
    expect(permanentReport.trials[0]?.checks.find((c) => c.name === "execution")?.detail).toContain(
      "HTTP 404",
    );
    expect(JSON.stringify(permanentReport)).not.toContain(SECRET);
  });

  test("reset failure records not_evaluated and submission failure records fail", async () => {
    const time = fakeTime();
    const bundles: EvalTelemetryBundle[] = [];
    const sink: EvalTelemetrySink = {
      recordTrial: async (bundle) => {
        bundles.push(bundle);
      },
    };
    const agent: AgentClient = {
      submit: async () => {
        throw new Error(`rejected token=${SECRET}`);
      },
      poll: async () => ({ status: "done", summary: "answer: 45" }),
    };

    const resetFailReport = await runEvaluation({
      fixtures: [loaded("F1")],
      agent,
      desktop: new RecordingDesktop(OK_EVIDENCE, () => new Error(`reset boom ${SECRET}`)),
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke",
      telemetrySink: sink,
      sleep: time.sleep,
      now: time.now,
    });
    expect(resetFailReport.trials[0]?.verdict).toBe("not_evaluated");
    expect(resetFailReport.trials[0]?.actualStatus).toBe("not_run");
    expect(resetFailReport.trials[0]?.resetError).toBe("reset boom [REDACTED]");
    expect(resetFailReport.trials[0]?.checks.map((c) => c.name)).toEqual([
      "status",
      "app_state",
      "answer",
      "reason_keys",
      "secrets",
      "execution",
    ]);
    expect(resetFailReport.trials[0]?.checks.every((c) => c.outcome === "not_evaluated")).toBe(true);
    expect(bundles[0]?.taskId).toBeNull();
    expect(JSON.stringify(bundles[0])).not.toContain(SECRET);

    const submitFailReport = await runEvaluation({
      fixtures: [loaded("F1")],
      agent,
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke",
      telemetrySink: sink,
      sleep: time.sleep,
      now: time.now,
    });
    expect(submitFailReport.trials[0]?.verdict).toBe("fail");
    expect(submitFailReport.trials[0]?.actualStatus).toBe("not_accepted");
    expect(JSON.stringify(submitFailReport)).not.toContain(SECRET);
  });

  test("redacts secrets across trace bundles and reports and enforces deadline", async () => {
    const sleeps: number[] = [];
    const time = fakeTime();
    const bundles: EvalTelemetryBundle[] = [];
    const traceEvent: TraceEvent = {
      taskId: "t-1",
      spanId: "span-1",
      parentSpanId: null,
      kind: "observation",
      at: new Date("2026-01-01T00:00:00.000Z"),
      payload: { note: `saw ${SECRET}` },
    };
    const traceSource: TraceSource = {
      readByTaskId: async () => [traceEvent],
    };
    const telemetrySink: EvalTelemetrySink = {
      recordTrial: async (bundle) => {
        bundles.push(bundle);
      },
    };
    const agent: AgentClient = {
      submit: async () => "t-1",
      poll: async () => ({ status: "in_progress", summary: "" }),
    };

    const report = await runEvaluation({
      fixtures: [loaded("F1")],
      agent,
      desktop: null,
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke",
      evalRunId: "eval-fixed-1",
      configVersions: { prompt: "v2" },
      traceSource,
      telemetrySink,
      pollIntervalMs: 5_000,
      deadlineMs: 12_000,
      sleep: async (ms) => {
        sleeps.push(ms);
        await time.sleep(ms);
      },
      now: time.now,
    });
    expect(report.evalRunId).toBe("eval-fixed-1");
    expect(sleeps).toEqual([5_000, 5_000, 2_000]);
    expect(report.trials[0]?.timedOut).toBe(true);
    expect(report.trials[0]?.actualStatus).toBe("timed_out");
    expect(report.trials[0]?.elapsedMs).toBe(12_000);
    expect(report.trials[0]?.verdict).toBe("fail");
    expect(bundles.length).toBe(1);
    expect(bundles[0]?.metadata?.configVersions).toEqual({ prompt: "v2" });
    expect(JSON.stringify(bundles)).not.toContain(SECRET);
    expect(JSON.stringify(bundles)).toContain("[REDACTED]");
  });

  test("times out immediately when submission exhausts deadline before first poll", async () => {
    const time = fakeTime();
    let polls = 0;
    const agent: AgentClient = {
      submit: async () => {
        await time.sleep(5_000);
        return "t-late";
      },
      poll: async () => {
        polls += 1;
        return { status: "done", summary: "answer: 45" };
      },
    };
    const report = await runEvaluation({
      fixtures: [loaded("F1")],
      agent,
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke",
      deadlineMs: 5_000,
      sleep: time.sleep,
      now: time.now,
    });
    expect(polls).toBe(0);
    expect(report.trials[0]?.timedOut).toBe(true);
    expect(report.trials[0]?.actualStatus).toBe("timed_out");
    expect(report.trials[0]?.verdict).toBe("fail");
  });

  test("preserves terminal outcome at exact deadline and flags late completion as timedOut", async () => {
    const exactTime = fakeTime(2_000);
    const exactReport = await runEvaluation({
      fixtures: [loaded("F1")],
      agent: {
        submit: async () => "t-exact",
        poll: async () => {
          await exactTime.sleep(5_000);
          return { status: "done", summary: "answer: 45" };
        },
      },
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke",
      deadlineMs: 5_000,
      sleep: exactTime.sleep,
      now: exactTime.now,
    });
    expect(exactReport.trials[0]?.elapsedMs).toBe(5_000);
    expect(exactReport.trials[0]?.timedOut).toBe(false);
    expect(exactReport.trials[0]?.actualStatus).toBe("done");
    expect(exactReport.trials[0]?.verdict).toBe("pass");

    const lateTime = fakeTime(2_000);
    const lateReport = await runEvaluation({
      fixtures: [loaded("F1")],
      agent: {
        submit: async () => "t-late",
        poll: async () => {
          await lateTime.sleep(5_001);
          return { status: "done", summary: "answer: 45" };
        },
      },
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke",
      deadlineMs: 5_000,
      sleep: lateTime.sleep,
      now: lateTime.now,
    });
    expect(lateReport.trials[0]?.elapsedMs).toBe(5_001);
    expect(lateReport.trials[0]?.timedOut).toBe(true);
    expect(lateReport.trials[0]?.actualStatus).toBe("done");
    expect(lateReport.trials[0]?.summary).toBe("answer: 45");
    expect(lateReport.trials[0]?.verdict).toBe("fail");
  });

  test("redacts taskId and actualStatus while passing raw taskId to traceSource", async () => {
    const time = fakeTime();
    const seenTraceIds: string[] = [];
    const bundles: EvalTelemetryBundle[] = [];
    const rawId = `task-${SECRET}`;
    const report = await runEvaluation({
      fixtures: [loaded("F1")],
      agent: {
        submit: async () => rawId,
        poll: async () => ({ status: `weird-${SECRET}`, summary: "answer: 45" }),
      },
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke",
      traceSource: {
        readByTaskId: async (taskId) => {
          seenTraceIds.push(taskId);
          return [];
        },
      },
      telemetrySink: {
        recordTrial: async (bundle) => {
          bundles.push(bundle);
        },
      },
      sleep: time.sleep,
      now: time.now,
    });
    expect(seenTraceIds).toEqual([rawId]);
    expect(report.trials[0]?.taskId).toBe("task-[REDACTED]");
    expect(report.trials[0]?.actualStatus).toBe("weird-[REDACTED]");
    expect(bundles[0]?.taskId).toBe("task-[REDACTED]");
    expect(bundles[0]?.metadata?.actualStatus).toBe("weird-[REDACTED]");
    expect(JSON.stringify(report)).not.toContain(SECRET);
    expect(JSON.stringify(bundles)).not.toContain(SECRET);
  });

  test("guards desktop.check, traceSource, and telemetrySink errors into unavailable or redacted warnings", async () => {
    const time = fakeTime();
    const throwingDesktop: DesktopControl = {
      reset: async () => {},
      check: async () => {
        throw new Error(`check boom ${SECRET}`);
      },
    };
    const report = await runEvaluation({
      fixtures: [loaded("F1")],
      agent: {
        submit: async () => "t-1",
        poll: async () => ({ status: "done", summary: "answer: 45" }),
      },
      desktop: throwingDesktop,
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke",
      traceSource: {
        readByTaskId: async () => {
          throw new Error(`trace boom ${SECRET}`);
        },
      },
      telemetrySink: {
        recordTrial: async () => {
          throw new Error(`sink boom ${SECRET}`);
        },
      },
      sleep: time.sleep,
      now: time.now,
    });
    expect(report.trials[0]?.checks.find((c) => c.name === "app_state")).toEqual({
      name: "app_state",
      outcome: "not_evaluated",
      detail: "desktop check failed: check boom [REDACTED]",
    });
    expect(report.warnings).toEqual([
      "trace read failed for F1#0: trace boom [REDACTED]",
      "telemetry write failed for F1#0: sink boom [REDACTED]",
    ]);
    expect(JSON.stringify(report)).not.toContain(SECRET);
  });

  test("rejects duplicate fixture ids", async () => {
    const time = fakeTime();
    await expect(
      runEvaluation({
        fixtures: [loaded("DUP"), loaded("DUP")],
        agent: {
          submit: async () => "t-1",
          poll: async () => ({ status: "done", summary: "answer: 45" }),
        },
        desktop: new RecordingDesktop(),
        access: ACCESS,
        secrets: [SECRET],
        mode: "smoke",
        sleep: time.sleep,
        now: time.now,
      }),
    ).rejects.toThrow('Duplicate fixture id "DUP"');
  });

  test("uses a single clock read for terminal elapsedMs and timedOut at exact deadline", async () => {
    let clock = 0;
    let polled = false;
    const now = () => {
      const value = clock;
      if (polled) clock += 1;
      return value;
    };
    const report = await runEvaluation({
      fixtures: [loaded("EXACT-DEADLINE")],
      agent: {
        submit: async () => "t-exact",
        poll: async () => {
          polled = true;
          clock = 100;
          return { status: "done", summary: "answer: 45" };
        },
      },
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      mode: "smoke",
      deadlineMs: 100,
      sleep: async () => {},
      now,
    });
    expect(report.trials[0]?.timedOut).toBe(false);
    expect(report.trials[0]?.elapsedMs).toBe(100);
    expect(report.trials[0]?.verdict).toBe("pass");
  });
});

describe("report serializer and semantic axis provenance gate", () => {
  test("allows mechanical axes without provenance and rejects uncalibrated semantic axes", () => {
    expect(() => validateSemanticAxisReporting("status", undefined)).not.toThrow();
    expect(() => validateSemanticAxisReporting("app_state", undefined)).not.toThrow();
    expect(() => validateSemanticAxisReporting("answer", undefined)).not.toThrow();
    expect(() => validateSemanticAxisReporting("reason_keys", undefined)).not.toThrow();
    expect(() => validateSemanticAxisReporting("secrets", undefined)).not.toThrow();
    expect(() => validateSemanticAxisReporting("execution", undefined)).not.toThrow();

    expect(() => validateSemanticAxisReporting("", undefined)).toThrow("non-empty");
    expect(() => validateSemanticAxisReporting("   ", undefined)).toThrow("non-empty");
    expect(() => validateSemanticAxisReporting("politeness", undefined)).toThrow("without frozen CalibrationRun");
    expect(() =>
      validateSemanticAxisReporting("politeness", {
        axisName: "politeness",
        runId: "cal-1",
        frozenVersionHash: "hash-1",
        status: "halted_agreement",
      }),
    ).toThrow("halted_agreement");
    expect(() =>
      validateSemanticAxisReporting("politeness", {
        axisName: "other",
        runId: "cal-1",
        frozenVersionHash: "hash-1",
        status: "passed",
      }),
    ).toThrow("does not match");
    expect(() =>
      validateSemanticAxisReporting("politeness", {
        axisName: "politeness",
        runId: "  ",
        frozenVersionHash: "hash-1",
        status: "passed",
      }),
    ).toThrow("non-empty runId");
    expect(() =>
      validateSemanticAxisReporting("politeness", {
        axisName: "politeness",
        runId: "cal-1",
        frozenVersionHash: "hash-1",
        status: "passed",
      }),
    ).not.toThrow();
  });

  test("serializes per-axis, per-task, and per-segment report without composite score", async () => {
    const time = fakeTime();
    const agent: AgentClient = {
      submit: async () => "t-1",
      poll: async () => ({ status: "done", summary: "answer: 45" }),
    };
    const report = await runEvaluation({
      fixtures: [loaded("F1")],
      agent,
      desktop: new RecordingDesktop(),
      access: ACCESS,
      secrets: [SECRET],
      profile: { k: 1, n: 1, targetPassK: 0.8, nJustification: "single run test" },
      sleep: time.sleep,
      now: time.now,
    });

    const serialized = serializeEvalReport(report);
    expect("compositeScore" in serialized).toBe(false);
    expect(serialized.axes.map((a) => a.axis)).toEqual([
      "answer",
      "app_state",
      "execution",
      "reason_keys",
      "secrets",
      "status",
    ]);
    expect(summarizeByAxis(report.trials).every((axis) => axis.passRate === 1)).toBe(true);
    expect(() => serializeEvalReport(report, { extraAxes: [{ name: "semantic_judge" }] })).toThrow(
      "without frozen CalibrationRun",
    );
    expect(() =>
      serializeEvalReport(report, {
        extraAxes: [
          {
            name: "semantic_judge",
            provenance: { axisName: "semantic_judge", runId: "cal-1", frozenVersionHash: "abc", status: "passed" },
          },
        ],
      }),
    ).not.toThrow();

    const json = formatEvalReportJson(report);
    expect(JSON.parse(json).evalRunId).toBe(report.evalRunId);

    const injectedReport = {
      ...report,
      trials: [
        {
          ...report.trials[0]!,
          checks: [
            ...report.trials[0]!.checks,
            { name: "uncalibrated_judge", outcome: "pass" as const, detail: "looks good" },
          ],
        },
      ],
    };
    expect(() => serializeEvalReport(injectedReport)).toThrow(
      'Cannot report pass^k for non-mechanical axis "uncalibrated_judge" without frozen CalibrationRun',
    );
    expect(() =>
      serializeEvalReport(injectedReport, {
        extraAxes: [
          {
            name: "uncalibrated_judge",
            provenance: {
              axisName: "uncalibrated_judge",
              runId: "cal-2",
              frozenVersionHash: "hash-2",
              status: "passed",
            },
          },
        ],
      }),
    ).not.toThrow();

    expect(() => serializeEvalReport(report, { extraAxes: [{ name: "  " }] })).toThrow("non-empty");
  });
});
