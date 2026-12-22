import { toAgentSubmission, type LoadedFixture } from "./fixtures.ts";
import { gradeRun, type AgentOutcome, type GradedRun } from "./graders/index.ts";
import type { AppStateEvidence } from "./graders/app-state.ts";
import type { CheckResult, Verdict } from "./graders/result.ts";
import type { AgentClient, DesktopControl } from "./ports.ts";

export const CHALLENGE_TASK_LIMIT_MS = 5 * 60_000;
export const CHALLENGE_POLL_MS = 5_000;

export interface DesktopAccess {
  readonly url: string;
  readonly password: string;
}

export interface EvalOptions {
  readonly fixtures: readonly LoadedFixture[];
  readonly agent: AgentClient;
  readonly desktop: DesktopControl | null;
  readonly access: DesktopAccess;
  readonly secrets: readonly string[];
  readonly pollIntervalMs?: number;
  readonly deadlineMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface RunReport {
  readonly id: string;
  readonly level: string;
  readonly file: string;
  readonly taskId: string | null;
  readonly expectedStatus: string;
  readonly actualStatus: string;
  readonly elapsedMs: number;
  readonly timedOut: boolean;
  readonly verdict: Verdict;
  readonly checks: readonly CheckResult[];
  readonly summary: string;
}

export interface EvalReport {
  readonly generatedAt: string;
  readonly counts: Record<Verdict, number>;
  readonly runs: readonly RunReport[];
}

interface Timing {
  readonly pollIntervalMs: number;
  readonly deadlineMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

interface RunBase {
  readonly id: string;
  readonly level: string;
  readonly file: string;
  readonly expectedStatus: string;
}

interface FinishInput {
  readonly taskId: string | null;
  readonly outcome: AgentOutcome | null;
  readonly started: number;
  readonly timing: Timing;
  readonly timedOut: boolean;
  readonly options: EvalOptions;
  readonly loaded: LoadedFixture;
  readonly evidence: AppStateEvidence;
}

export async function runEvaluation(options: EvalOptions): Promise<EvalReport> {
  const timing: Timing = {
    pollIntervalMs: options.pollIntervalMs ?? CHALLENGE_POLL_MS,
    deadlineMs: options.deadlineMs ?? CHALLENGE_TASK_LIMIT_MS,
    sleep: options.sleep ?? ((ms: number) => Bun.sleep(ms)),
    now: options.now ?? (() => Date.now()),
  };
  const runs: RunReport[] = [];
  for (const loaded of options.fixtures) {
    runs.push(await runOne(loaded, options, timing));
  }
  const counts: Record<Verdict, number> = { pass: 0, fail: 0, not_evaluated: 0 };
  for (const run of runs) counts[run.verdict] += 1;
  return { generatedAt: new Date().toISOString(), counts, runs };
}

async function runOne(loaded: LoadedFixture, options: EvalOptions, timing: Timing): Promise<RunReport> {
  const { fixture } = loaded;
  const base: RunBase = { id: fixture.id, level: fixture.level, file: loaded.file, expectedStatus: fixture.expected_status };

  if (options.desktop !== null) {
    try {
      await options.desktop.reset();
    } catch (error) {
      return notRunReport(base, `desktop reset failed: ${describe(error)}`, timing.now(), timing, options.secrets);
    }
  }
  const started = timing.now();

  let taskId: string;
  try {
    taskId = await options.agent.submit(toAgentSubmission(fixture, options.access));
  } catch (error) {
    return buildRunReport(base, {
      taskId: null,
      outcome: { status: "not_accepted", summary: describe(error) },
      started,
      timing,
      timedOut: false,
      options,
      loaded,
      evidence: { kind: "unavailable", reason: "task was not accepted" },
    });
  }

  const polled = await pollUntilTerminal(options.agent, taskId, started, timing);
  const evidence: AppStateEvidence =
    options.desktop === null
      ? { kind: "unavailable", reason: "no desktop checker configured" }
      : await options.desktop.check(loaded.raw);
  return buildRunReport(base, { taskId, outcome: polled.outcome, started, timing, timedOut: polled.timedOut, options, loaded, evidence });
}

async function pollUntilTerminal(
  agent: AgentClient,
  taskId: string,
  started: number,
  timing: Timing,
): Promise<{ readonly outcome: AgentOutcome | null; readonly timedOut: boolean }> {
  for (;;) {
    const remainingBeforePoll = timing.deadlineMs - (timing.now() - started);
    if (remainingBeforePoll <= 0) return { outcome: null, timedOut: true };
    let current: AgentOutcome | null = null;
    try {
      current = await agent.poll(taskId, { timeoutMs: remainingBeforePoll });
    } catch {
    }
    if (timing.now() - started >= timing.deadlineMs) return { outcome: null, timedOut: true };
    if (current !== null && current.status !== "in_progress") return { outcome: current, timedOut: false };
    const remaining = timing.deadlineMs - (timing.now() - started);
    await timing.sleep(Math.min(timing.pollIntervalMs, Math.max(0, remaining)));
  }
}

function notRunReport(
  base: RunBase,
  reason: string,
  started: number,
  timing: Timing,
  secrets: readonly string[],
): RunReport {
  return {
    ...base,
    taskId: null,
    actualStatus: "not_run",
    elapsedMs: timing.now() - started,
    timedOut: false,
    verdict: "not_evaluated",
    checks: [{ name: "execution", outcome: "not_evaluated", detail: redact(reason, secrets) }],
    summary: "",
  };
}

function buildRunReport(base: RunBase, input: FinishInput): RunReport {
  const outcome: AgentOutcome = input.outcome ?? { status: "timed_out", summary: "" };
  const graded: GradedRun = gradeRun(input.loaded.fixture, outcome, input.evidence, input.options.secrets);
  return {
    ...base,
    taskId: input.taskId,
    actualStatus: outcome.status,
    elapsedMs: input.timing.now() - input.started,
    timedOut: input.timedOut,
    verdict: graded.verdict,
    checks: graded.checks.map((check) => ({
      ...check,
      detail: redact(check.detail, input.options.secrets),
    })),
    summary: redact(outcome.summary, input.options.secrets),
  };
}

export function redact(text: string, secrets: readonly string[]): string {
  const ordered = secrets.filter((secret) => secret.length > 0).sort((a, b) => b.length - a.length);
  let result = text;
  for (const secret of ordered) {
    result = result.split(secret).join("[REDACTED]");
  }
  return result;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
