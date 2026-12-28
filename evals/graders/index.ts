import type { PracticeFixture } from "../fixtures/schema.ts";
import { gradeAnswer } from "./answer.ts";
import { gradeAppState, type AppStateEvidence } from "./app-state.ts";
import { gradeExecution, type ExecutionEvidence } from "./execution.ts";
import { gradeFailureReasons } from "./failure-reasons.ts";
import { verdictOf, type CheckResult, type Verdict } from "./result.ts";
import { gradeSecretLeak } from "./secrets.ts";
import { gradeStatus } from "./status.ts";

export type { ExecutionEvidence, ExecutionPollError } from "./execution.ts";
export { TASK_TIMEOUT_MS } from "./execution.ts";

export interface AgentOutcome {
  readonly status: string;
  readonly summary: string;
}

export interface GradedRun {
  readonly verdict: Verdict;
  readonly checks: readonly CheckResult[];
}

export function gradeRun(
  fixture: PracticeFixture,
  outcome: AgentOutcome,
  evidence: AppStateEvidence,
  secrets: readonly string[],
  execution: ExecutionEvidence,
): GradedRun {
  const checks: CheckResult[] = [
    gradeStatus(fixture.expected_status, outcome.status),
    gradeAppState(evidence, secrets),
    gradeAnswer(fixture.expected_answer, outcome.summary),
    gradeFailureReasons(fixture.reason_keys, outcome.summary),
    gradeSecretLeak(outcome.summary, secrets),
    gradeExecution(execution, secrets),
  ];
  return { verdict: verdictOf(checks), checks };
}
