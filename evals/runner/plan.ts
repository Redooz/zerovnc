import type { LoadedFixture } from "../fixtures/schema.ts";
import { TASK_TIMEOUT_MS } from "../graders/index.ts";
import type { AgentHealth } from "../ports.ts";
import { redactText } from "../redaction.ts";
import { describeError } from "./poll-errors.ts";
import type { ReliabilityProfile } from "./reliability.ts";
import type { PreRegistrationHeader } from "./report-types.ts";
import type { EvalMode, EvalOptions, RunPlan, ScheduledTrial, Timing, TrialOrder } from "./types.ts";

export const CHALLENGE_TASK_LIMIT_MS = TASK_TIMEOUT_MS;
export const CHALLENGE_POLL_MS = 5_000;
export const DEFAULT_RELIABILITY_PROFILE: ReliabilityProfile = { k: 3, n: 5, targetPassK: 0.8 };

interface ModePlan {
  readonly profile: ReliabilityProfile;
  readonly emitsPassK: boolean;
  readonly modeLabel: string;
}

export function resolveTiming(options: EvalOptions): Timing {
  return {
    pollIntervalMs: options.pollIntervalMs ?? CHALLENGE_POLL_MS,
    deadlineMs: options.deadlineMs ?? CHALLENGE_TASK_LIMIT_MS,
    sleep: options.sleep ?? ((ms: number) => Bun.sleep(ms)),
    now: options.now ?? (() => Date.now()),
  };
}

export function prepareRunPlan(options: EvalOptions): RunPlan {
  assertUniqueFixtures(options.fixtures);
  const mode: EvalMode = options.mode ?? "reliability";
  const trialOrder: TrialOrder = options.trialOrder ?? "sequential";
  const warnings: string[] = [];
  const evalRunId = options.evalRunId ?? crypto.randomUUID();
  const modePlan = resolveModePlan(mode, options.profile, warnings);
  const preRegistration = buildPreRegistrationHeader(
    mode,
    modePlan,
    trialOrder,
    options.configVersions,
  );
  return {
    evalRunId,
    mode,
    trialOrder,
    profile: modePlan.profile,
    emitsPassK: modePlan.emitsPassK,
    preRegistration,
    warnings,
  };
}

function assertUniqueFixtures(fixtures: readonly LoadedFixture[]): void {
  const seenIds = new Set<string>();
  for (const loaded of fixtures) {
    const id = loaded.fixture.id;
    if (seenIds.has(id)) {
      throw new Error(`Duplicate fixture id "${id}" in evaluation input`);
    }
    seenIds.add(id);
  }
}

function resolveModePlan(
  mode: EvalMode,
  input: Partial<ReliabilityProfile> | undefined,
  warnings: string[],
): ModePlan {
  if (mode === "smoke") return resolveSmokePlan(input);
  if (mode === "learning") return resolveLearningPlan(input);
  return resolveReliabilityPlan(input, warnings);
}

function resolveSmokePlan(input: Partial<ReliabilityProfile> | undefined): ModePlan {
  if (input?.n !== undefined && input.n !== 1) {
    throw new Error(`smoke mode requires n = 1, received n = ${input.n}`);
  }
  return {
    profile: { k: 1, n: 1, targetPassK: input?.targetPassK ?? 1 },
    emitsPassK: false,
    modeLabel: "non-reliability diagnostic (smoke, n=1)",
  };
}

function resolveLearningPlan(input: Partial<ReliabilityProfile> | undefined): ModePlan {
  const k = input?.k ?? DEFAULT_RELIABILITY_PROFILE.k;
  const n = input?.n ?? 1;
  const targetPassK = input?.targetPassK ?? DEFAULT_RELIABILITY_PROFILE.targetPassK;
  validateTargetPassK(targetPassK);
  assertMinInteger(k, 1, `learning mode requires integer k >= 1, received ${k}`);
  assertMinInteger(n, 1, `learning mode requires integer n >= 1, received ${n}`);
  return {
    profile: withOptionalJustification({ k, n, targetPassK }, input?.nJustification),
    emitsPassK: false,
    modeLabel: "non-independent learning evaluation (cross-task persistence allowed)",
  };
}

function resolveReliabilityPlan(
  input: Partial<ReliabilityProfile> | undefined,
  warnings: string[],
): ModePlan {
  const k = input?.k ?? DEFAULT_RELIABILITY_PROFILE.k;
  const n = input?.n ?? DEFAULT_RELIABILITY_PROFILE.n;
  const targetPassK = input?.targetPassK ?? DEFAULT_RELIABILITY_PROFILE.targetPassK;
  const nJustification = input?.nJustification;
  assertMinInteger(k, 1, `reliability profile requires integer k >= 1, received ${k}`);
  assertMinInteger(n, k, `reliability profile requires integer n >= k (${k}), received ${n}`);
  validateTargetPassK(targetPassK);
  if (n === k) {
    if (nJustification === undefined || nJustification.trim().length === 0) {
      throw new Error("reliability profile requires non-empty nJustification when n === k");
    }
    warnings.push("reliability profile sets n === k, which yields maximum variance");
  }
  return {
    profile: withOptionalJustification({ k, n, targetPassK }, nJustification),
    emitsPassK: true,
    modeLabel: "independent reliability evaluation",
  };
}

function withOptionalJustification(
  base: Omit<ReliabilityProfile, "nJustification">,
  nJustification: string | undefined,
): ReliabilityProfile {
  return nJustification === undefined ? base : { ...base, nJustification };
}

function assertMinInteger(value: number, min: number, message: string): void {
  if (!Number.isInteger(value) || value < min) throw new Error(message);
}

function validateTargetPassK(targetPassK: number): void {
  if (!Number.isFinite(targetPassK) || targetPassK <= 0 || targetPassK > 1) {
    throw new Error(`reliability profile requires 0 < targetPassK <= 1, received ${targetPassK}`);
  }
}

function buildPreRegistrationHeader(
  mode: EvalMode,
  modePlan: ModePlan,
  trialOrder: TrialOrder,
  configVersions: Readonly<Record<string, string>> | undefined,
): PreRegistrationHeader {
  const { profile } = modePlan;
  return {
    mode,
    modeLabel: modePlan.modeLabel,
    emitsPassK: modePlan.emitsPassK,
    k: profile.k,
    n: profile.n,
    targetPassK: profile.targetPassK,
    ...(profile.nJustification === undefined ? {} : { nJustification: profile.nJustification }),
    trialOrder,
    startedAt: new Date().toISOString(),
    ...(configVersions === undefined ? {} : { configVersions }),
  };
}

export async function assertReliabilityIndependence(
  options: EvalOptions,
  warnings: string[],
): Promise<void> {
  const learningEnv = options.env?.LEARNING_ENABLED?.trim().toLowerCase() ?? "";
  if (learningEnv === "true" || learningEnv === "1") {
    throw new Error('reliability mode refuses to run with LEARNING_ENABLED=true (or 1); use mode "learning"');
  }
  if (options.agent.health === undefined) return;
  let health: AgentHealth;
  try {
    health = await options.agent.health({ timeoutMs: options.deadlineMs ?? CHALLENGE_TASK_LIMIT_MS });
  } catch (error) {
    throw new Error(`agent health check failed: ${redactText(describeError(error), options.secrets)}`);
  }
  if (!health.ok) {
    throw new Error("reliability mode refuses to run against an unhealthy agent (/health ok=false)");
  }
  if (health.learningEnabled === true) {
    throw new Error('reliability mode refuses to run while agent reports learningEnabled=true; use mode "learning"');
  }
  if (health.learningEnabled === undefined) {
    warnings.push("agent /health did not report learningEnabled; learning state could not be verified");
  }
}

export function buildTrialSchedule(
  fixtures: readonly LoadedFixture[],
  n: number,
  trialOrder: TrialOrder,
): ScheduledTrial[] {
  const schedule: ScheduledTrial[] = [];
  if (trialOrder === "interleaved") {
    for (let trialIndex = 0; trialIndex < n; trialIndex += 1) {
      for (const loaded of fixtures) schedule.push({ loaded, trialIndex });
    }
    return schedule;
  }
  for (const loaded of fixtures) {
    for (let trialIndex = 0; trialIndex < n; trialIndex += 1) schedule.push({ loaded, trialIndex });
  }
  return schedule;
}
