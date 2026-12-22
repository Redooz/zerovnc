import type { PracticeFixture } from "../fixtures.ts";
import type { AppStateEvidence } from "./app-state.ts";
import { gradeAppState } from "./app-state.ts";
import { gradeAnswer } from "./answer.ts";
import { gradeFailureReasons } from "./failure-reasons.ts";
import { gradeSecretLeak } from "./secrets.ts";
import { gradeStatus } from "./status.ts";
import { verdictOf, type CheckResult, type Verdict } from "./result.ts";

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
): GradedRun {
  const checks: CheckResult[] = [
    gradeStatus(fixture.expected_status, outcome.status),
    gradeAppState(evidence),
    gradeAnswer(fixture.expected_answer, outcome.summary),
    gradeFailureReasons(fixture.reason_keys, outcome.summary),
    gradeSecretLeak(outcome.summary, secrets),
  ];
  return { verdict: verdictOf(checks), checks };
}
