import { redactText } from "../redaction.ts";
import type { CheckResult } from "./result.ts";

export const TASK_TIMEOUT_MS = 300_000;

export interface ExecutionPollError {
  readonly kind: string;
  readonly message: string;
  readonly status?: number;
}

export interface ExecutionEvidence {
  readonly deadlineMs: number;
  readonly elapsedMs: number;
  readonly timedOut: boolean;
  readonly resetFailed?: boolean;
  readonly resetError?: string;
  readonly submitFailed?: boolean;
  readonly submitError?: string;
  readonly permanentPollError?: ExecutionPollError;
  readonly transientPollErrorCount?: number;
}

export function gradeExecution(evidence: ExecutionEvidence, secrets: readonly string[] = []): CheckResult {
  if (evidence.resetFailed) {
    const reason = evidence.resetError ?? "unknown error";
    return {
      name: "execution",
      outcome: "not_evaluated",
      detail: redactText(`desktop reset failed: ${reason}`, secrets),
    };
  }
  if (evidence.submitFailed) {
    const reason = evidence.submitError ?? "unknown error";
    return {
      name: "execution",
      outcome: "fail",
      detail: redactText(`submission failed: ${reason}`, secrets),
    };
  }
  if (evidence.permanentPollError !== undefined) {
    const { kind, message, status } = evidence.permanentPollError;
    const statusSuffix = status === undefined ? "" : ` (HTTP ${status})`;
    return {
      name: "execution",
      outcome: "fail",
      detail: redactText(`permanent poll error [${kind}]${statusSuffix}: ${message}`, secrets),
    };
  }
  if (evidence.timedOut || evidence.elapsedMs > evidence.deadlineMs) {
    return {
      name: "execution",
      outcome: "fail",
      detail: `exceeded deadline (${evidence.elapsedMs}ms, limit ${evidence.deadlineMs}ms)`,
    };
  }
  const retries = evidence.transientPollErrorCount ?? 0;
  return {
    name: "execution",
    outcome: "pass",
    detail:
      retries > 0
        ? `completed within deadline (${retries} transient poll retry/retries)`
        : "completed within deadline",
  };
}
