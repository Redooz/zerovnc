import {
  extractSegment,
  toAgentSubmission,
  type DesktopAccess,
  type LoadedFixture,
  type Segment,
} from "../fixtures/schema.ts";
import type { AppStateEvidence } from "../graders/app-state.ts";
import {
  TASK_TIMEOUT_MS,
  gradeRun,
  type AgentOutcome,
  type ExecutionEvidence,
  type GradedRun,
} from "../graders/index.ts";
import type { CheckResult, Verdict } from "../graders/result.ts";
import type {
  AgentClient,
  DesktopControl,
  EvalTelemetryBundle,
  EvalTelemetrySink,
  TraceSource,
} from "../ports.ts";
import { redactText, redactValue } from "../redaction.ts";
import { classifyPollError, type ClassifiedPollError } from "./poll-errors.ts";
import {
  computeSegmentSummaries,
  computeTaskReliability,
  type ReliabilityProfile,
  type SegmentReliabilitySummary,
  type TaskReliabilitySummary,
} from "./reliability.ts";

export const CHALLENGE_TASK_LIMIT_MS = TASK_TIMEOUT_MS;
export const CHALLENGE_POLL_MS = 5_000;
export const DEFAULT_RELIABILITY_PROFILE: ReliabilityProfile = { k: 3, n: 5, targetPassK: 0.8 };

export type EvalMode = "reliability" | "smoke" | "learning";
export type TrialOrder = "sequential" | "interleaved";

export interface EvalOptions {
  readonly fixtures: readonly LoadedFixture[];
  readonly agent: AgentClient;
  readonly desktop: DesktopControl | null;
  readonly access: DesktopAccess;
  readonly secrets: readonly string[];
  readonly mode?: EvalMode;
  readonly profile?: Partial<ReliabilityProfile>;
  readonly trialOrder?: TrialOrder;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly configVersions?: Readonly<Record<string, string>>;
  readonly evalRunId?: string;
  readonly traceSource?: TraceSource;
  readonly telemetrySink?: EvalTelemetrySink;
  readonly pollIntervalMs?: number;
  readonly deadlineMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface PreRegistrationHeader {
  readonly mode: EvalMode;
  readonly modeLabel: string;
  readonly emitsPassK: boolean;
  readonly k: number;
  readonly n: number;
  readonly targetPassK: number;
  readonly nJustification?: string;
  readonly trialOrder: TrialOrder;
  readonly startedAt: string;
  readonly configVersions?: Readonly<Record<string, string>>;
}

export interface TrialReport {
  readonly fixtureId: string;
  readonly trialIndex: number;
  readonly segment: Segment;
  readonly file: string;
  readonly taskId: string | null;
  readonly expectedStatus: string;
  readonly actualStatus: string;
  readonly elapsedMs: number;
  readonly timedOut: boolean;
  readonly verdict: Verdict;
  readonly checks: readonly CheckResult[];
  readonly summary: string;
  readonly pollErrors: readonly ClassifiedPollError[];
  readonly resetError?: string;
}

export interface EvalReport {
  readonly evalRunId: string;
  readonly generatedAt: string;
  readonly mode: EvalMode;
  readonly preRegistration: PreRegistrationHeader;
  readonly warnings: readonly string[];
  readonly counts: Record<Verdict, number>;
  readonly trials: readonly TrialReport[];
  readonly tasks: readonly TaskReliabilitySummary[];
  readonly segments: readonly SegmentReliabilitySummary[];
}

interface RunPlan {
  readonly evalRunId: string;
  readonly mode: EvalMode;
  readonly trialOrder: TrialOrder;
  readonly profile: ReliabilityProfile;
  readonly emitsPassK: boolean;
  readonly preRegistration: PreRegistrationHeader;
  readonly warnings: readonly string[];
}

interface Timing {
  readonly pollIntervalMs: number;
  readonly deadlineMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

interface ScheduledTrial {
  readonly loaded: LoadedFixture;
  readonly trialIndex: number;
}

interface PollResult {
  readonly outcome: AgentOutcome | null;
  readonly timedOut: boolean;
  readonly pollErrors: readonly ClassifiedPollError[];
  readonly permanentPollError?: ClassifiedPollError;
}

export async function runEvaluation(options: EvalOptions): Promise<EvalReport> {
  const plan = prepareRunPlan(options);
  if (plan.mode === "reliability") await assertReliabilityIndependence(options);
  const timing = resolveTiming(options);
  const schedule = buildTrialSchedule(options.fixtures, plan.profile.n, plan.trialOrder);
  const trials = await executeTrials(schedule, options, plan, timing);
  return buildEvalReport(options, plan, trials);
}

function resolveTiming(options: EvalOptions): Timing {
  return {
    pollIntervalMs: options.pollIntervalMs ?? CHALLENGE_POLL_MS,
    deadlineMs: options.deadlineMs ?? CHALLENGE_TASK_LIMIT_MS,
    sleep: options.sleep ?? ((ms: number) => Bun.sleep(ms)),
    now: options.now ?? (() => Date.now()),
  };
}

function prepareRunPlan(options: EvalOptions): RunPlan {
  const mode: EvalMode = options.mode ?? "reliability";
  const trialOrder: TrialOrder = options.trialOrder ?? "sequential";
  const warnings: string[] = [];
  const evalRunId = options.evalRunId ?? crypto.randomUUID();
  const startedAt = new Date().toISOString();

  let profile: ReliabilityProfile;
  let emitsPassK: boolean;
  let modeLabel: string;

  if (mode === "smoke") {
    if (options.profile?.n !== undefined && options.profile.n !== 1) {
      throw new Error(`smoke mode requires n = 1, received n = ${options.profile.n}`);
    }
    profile = { k: 1, n: 1, targetPassK: options.profile?.targetPassK ?? 1 };
    emitsPassK = false;
    modeLabel = "non-reliability diagnostic (smoke, n=1)";
  } else if (mode === "learning") {
    const k = options.profile?.k ?? DEFAULT_RELIABILITY_PROFILE.k;
    const n = options.profile?.n ?? 1;
    const targetPassK = options.profile?.targetPassK ?? DEFAULT_RELIABILITY_PROFILE.targetPassK;
    validateTargetPassK(targetPassK);
    if (!Number.isInteger(k) || k < 1) throw new Error(`learning mode requires integer k >= 1, received ${k}`);
    if (!Number.isInteger(n) || n < 1) throw new Error(`learning mode requires integer n >= 1, received ${n}`);
    profile = {
      k,
      n,
      targetPassK,
      ...(options.profile?.nJustification === undefined ? {} : { nJustification: options.profile.nJustification }),
    };
    emitsPassK = false;
    modeLabel = "non-independent learning evaluation (cross-task persistence allowed)";
  } else {
    const k = options.profile?.k ?? DEFAULT_RELIABILITY_PROFILE.k;
    const n = options.profile?.n ?? DEFAULT_RELIABILITY_PROFILE.n;
    const targetPassK = options.profile?.targetPassK ?? DEFAULT_RELIABILITY_PROFILE.targetPassK;
    const nJustification = options.profile?.nJustification;
    if (!Number.isInteger(k) || k < 1) {
      throw new Error(`reliability profile requires integer k >= 1, received ${k}`);
    }
    if (!Number.isInteger(n) || n < k) {
      throw new Error(`reliability profile requires integer n >= k (${k}), received ${n}`);
    }
    validateTargetPassK(targetPassK);
    if (n === k) {
      if (nJustification === undefined || nJustification.trim().length === 0) {
        throw new Error("reliability profile requires non-empty nJustification when n === k");
      }
      warnings.push("reliability profile sets n === k, which yields maximum variance");
    }
    profile = {
      k,
      n,
      targetPassK,
      ...(nJustification === undefined ? {} : { nJustification }),
    };
    emitsPassK = true;
    modeLabel = "independent reliability evaluation";
  }

  const preRegistration: PreRegistrationHeader = {
    mode,
    modeLabel,
    emitsPassK,
    k: profile.k,
    n: profile.n,
    targetPassK: profile.targetPassK,
    ...(profile.nJustification === undefined ? {} : { nJustification: profile.nJustification }),
    trialOrder,
    startedAt,
    ...(options.configVersions === undefined ? {} : { configVersions: options.configVersions }),
  };

  return { evalRunId, mode, trialOrder, profile, emitsPassK, preRegistration, warnings };
}

function validateTargetPassK(targetPassK: number): void {
  if (!Number.isFinite(targetPassK) || targetPassK <= 0 || targetPassK > 1) {
    throw new Error(`reliability profile requires 0 < targetPassK <= 1, received ${targetPassK}`);
  }
}

async function assertReliabilityIndependence(options: EvalOptions): Promise<void> {
  if (options.env?.LEARNING_ENABLED === "true") {
    throw new Error('reliability mode refuses to run with LEARNING_ENABLED=true; use mode "learning"');
  }
  if (options.agent.health !== undefined) {
    const health = await options.agent.health({ timeoutMs: options.deadlineMs ?? CHALLENGE_TASK_LIMIT_MS });
    if (health.learningEnabled === true) {
      throw new Error('reliability mode refuses to run while agent reports learningEnabled=true; use mode "learning"');
    }
  }
}

function buildTrialSchedule(
  fixtures: readonly LoadedFixture[],
  n: number,
  trialOrder: TrialOrder,
): ScheduledTrial[] {
  const schedule: ScheduledTrial[] = [];
  if (trialOrder === "interleaved") {
    for (let trialIndex = 0; trialIndex < n; trialIndex += 1) {
      for (const loaded of fixtures) {
        schedule.push({ loaded, trialIndex });
      }
    }
    return schedule;
  }
  for (const loaded of fixtures) {
    for (let trialIndex = 0; trialIndex < n; trialIndex += 1) {
      schedule.push({ loaded, trialIndex });
    }
  }
  return schedule;
}

async function executeTrials(
  schedule: readonly ScheduledTrial[],
  options: EvalOptions,
  plan: RunPlan,
  timing: Timing,
): Promise<TrialReport[]> {
  const trials: TrialReport[] = [];
  for (const item of schedule) {
    const report = await runOneTrial(item, options, timing);
    await emitTrialTelemetry(report, options, plan);
    trials.push(report);
  }
  return trials;
}

async function runOneTrial(item: ScheduledTrial, options: EvalOptions, timing: Timing): Promise<TrialReport> {
  const { loaded, trialIndex } = item;
  const { fixture } = loaded;
  const segment = extractSegment(fixture);

  if (options.desktop !== null) {
    const resetStarted = timing.now();
    try {
      await options.desktop.reset({ locale: fixture.locale, app: fixture.app });
    } catch (error) {
      const redactedReason = redactText(describe(error), options.secrets);
      const execution: ExecutionEvidence = {
        deadlineMs: timing.deadlineMs,
        elapsedMs: timing.now() - resetStarted,
        timedOut: false,
        resetFailed: true,
        resetError: redactedReason,
      };
      return {
        fixtureId: fixture.id,
        trialIndex,
        segment,
        file: loaded.file,
        taskId: null,
        expectedStatus: fixture.expected_status,
        actualStatus: "not_run",
        elapsedMs: execution.elapsedMs,
        timedOut: false,
        verdict: "not_evaluated",
        checks: [{ name: "execution", outcome: "not_evaluated", detail: `desktop reset failed: ${redactedReason}` }],
        summary: "",
        pollErrors: [],
        resetError: redactedReason,
      };
    }
  }

  const started = timing.now();
  let taskId: string;
  try {
    taskId = await options.agent.submit(toAgentSubmission(fixture, options.access));
  } catch (error) {
    const submitError = redactText(describe(error), options.secrets);
    const execution: ExecutionEvidence = {
      deadlineMs: timing.deadlineMs,
      elapsedMs: timing.now() - started,
      timedOut: false,
      submitFailed: true,
      submitError,
    };
    return buildGradedTrialReport({
      loaded,
      trialIndex,
      segment,
      taskId: null,
      outcome: { status: "not_accepted", summary: submitError },
      evidence: { kind: "unavailable", reason: "task was not accepted" },
      execution,
      pollErrors: [],
      secrets: options.secrets,
    });
  }

  const polled = await pollUntilTerminal(options.agent, taskId, started, timing, options.secrets);
  const elapsedMs = timing.now() - started;
  const evidence: AppStateEvidence =
    options.desktop === null
      ? { kind: "unavailable", reason: "no desktop checker configured" }
      : await options.desktop.check(loaded.raw);

  const transientCount = polled.pollErrors.filter((entry) => entry.disposition === "transient").length;
  const execution: ExecutionEvidence = {
    deadlineMs: timing.deadlineMs,
    elapsedMs,
    timedOut: polled.timedOut,
    transientPollErrorCount: transientCount,
    ...(polled.permanentPollError === undefined
      ? {}
      : {
          permanentPollError: {
            kind: polled.permanentPollError.kind,
            message: polled.permanentPollError.message,
            ...(polled.permanentPollError.status === undefined
              ? {}
              : { status: polled.permanentPollError.status }),
          },
        }),
  };

  const outcome: AgentOutcome = polled.outcome ?? { status: "timed_out", summary: "" };
  return buildGradedTrialReport({
    loaded,
    trialIndex,
    segment,
    taskId,
    outcome,
    evidence,
    execution,
    pollErrors: polled.pollErrors,
    secrets: options.secrets,
  });
}

async function pollUntilTerminal(
  agent: AgentClient,
  taskId: string,
  started: number,
  timing: Timing,
  secrets: readonly string[],
): Promise<PollResult> {
  const pollErrors: ClassifiedPollError[] = [];
  for (;;) {
    const remainingBeforePoll = timing.deadlineMs - (timing.now() - started);
    if (remainingBeforePoll <= 0) {
      return { outcome: null, timedOut: true, pollErrors };
    }
    let current: AgentOutcome | null = null;
    try {
      current = await agent.poll(taskId, { timeoutMs: remainingBeforePoll });
    } catch (error) {
      const classified = classifyPollError(error, secrets);
      pollErrors.push(classified);
      if (classified.disposition === "permanent") {
        return {
          outcome: { status: "poll_error", summary: classified.message },
          timedOut: false,
          pollErrors,
          permanentPollError: classified,
        };
      }
    }
    if (timing.now() - started >= timing.deadlineMs) {
      return { outcome: null, timedOut: true, pollErrors };
    }
    if (current !== null && current.status !== "in_progress") {
      return { outcome: current, timedOut: false, pollErrors };
    }
    const remaining = timing.deadlineMs - (timing.now() - started);
    await timing.sleep(Math.min(timing.pollIntervalMs, Math.max(0, remaining)));
  }
}

interface GradedTrialInput {
  readonly loaded: LoadedFixture;
  readonly trialIndex: number;
  readonly segment: Segment;
  readonly taskId: string | null;
  readonly outcome: AgentOutcome;
  readonly evidence: AppStateEvidence;
  readonly execution: ExecutionEvidence;
  readonly pollErrors: readonly ClassifiedPollError[];
  readonly secrets: readonly string[];
}

function buildGradedTrialReport(input: GradedTrialInput): TrialReport {
  const graded: GradedRun = gradeRun(
    input.loaded.fixture,
    input.outcome,
    input.evidence,
    input.secrets,
    input.execution,
  );
  return {
    fixtureId: input.loaded.fixture.id,
    trialIndex: input.trialIndex,
    segment: input.segment,
    file: input.loaded.file,
    taskId: input.taskId,
    expectedStatus: input.loaded.fixture.expected_status,
    actualStatus: input.outcome.status,
    elapsedMs: input.execution.elapsedMs,
    timedOut: input.execution.timedOut,
    verdict: graded.verdict,
    checks: graded.checks.map((check) => ({
      ...check,
      detail: redactText(check.detail, input.secrets),
    })),
    summary: redactText(input.outcome.summary, input.secrets),
    pollErrors: input.pollErrors,
  };
}

async function emitTrialTelemetry(
  report: TrialReport,
  options: EvalOptions,
  plan: RunPlan,
): Promise<void> {
  if (options.telemetrySink === undefined) return;
  const rawTraces =
    report.taskId !== null && options.traceSource !== undefined
      ? await options.traceSource.readByTaskId(report.taskId)
      : [];
  const bundle: EvalTelemetryBundle = {
    evalRunId: plan.evalRunId,
    fixtureId: report.fixtureId,
    trialIndex: report.trialIndex,
    mode: plan.mode,
    taskId: report.taskId,
    verdict: report.verdict,
    segment: report.segment,
    checks: report.checks.map((check) => ({
      name: check.name,
      outcome: check.outcome,
      detail: redactText(check.detail, options.secrets),
    })),
    traces: redactValue(rawTraces, options.secrets),
    metadata: redactValue(
      {
        expectedStatus: report.expectedStatus,
        actualStatus: report.actualStatus,
        elapsedMs: report.elapsedMs,
        timedOut: report.timedOut,
        pollErrors: report.pollErrors,
        ...(report.resetError === undefined ? {} : { resetError: report.resetError }),
        ...(plan.preRegistration.configVersions === undefined
          ? {}
          : { configVersions: plan.preRegistration.configVersions }),
      },
      options.secrets,
    ),
  };
  await options.telemetrySink.recordTrial(bundle);
}

function buildEvalReport(
  options: EvalOptions,
  plan: RunPlan,
  trials: readonly TrialReport[],
): EvalReport {
  const counts: Record<Verdict, number> = { pass: 0, fail: 0, not_evaluated: 0 };
  const verdictsByFixture = new Map<string, Verdict[]>();
  for (const trial of trials) {
    counts[trial.verdict] += 1;
    const list = verdictsByFixture.get(trial.fixtureId);
    if (list) list.push(trial.verdict);
    else verdictsByFixture.set(trial.fixtureId, [trial.verdict]);
  }
  const tasks = options.fixtures.map((loaded) =>
    computeTaskReliability({
      fixtureId: loaded.fixture.id,
      segment: extractSegment(loaded.fixture),
      verdicts: verdictsByFixture.get(loaded.fixture.id) ?? [],
      profile: plan.profile,
      emitPassK: plan.emitsPassK,
    }),
  );
  const segments = computeSegmentSummaries(tasks);
  return {
    evalRunId: plan.evalRunId,
    generatedAt: new Date().toISOString(),
    mode: plan.mode,
    preRegistration: plan.preRegistration,
    warnings: plan.warnings,
    counts,
    trials,
    tasks,
    segments,
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
