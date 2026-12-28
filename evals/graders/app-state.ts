import { redactText } from "../redaction.ts";
import type { CheckResult } from "./result.ts";

export interface AppStateCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

export type AppStateEvidence =
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "checked"; readonly pass: boolean; readonly checks: readonly AppStateCheck[] };

export function gradeAppState(evidence: AppStateEvidence, secrets: readonly string[] = []): CheckResult {
  if (evidence.kind === "unavailable") {
    return {
      name: "app_state",
      outcome: "not_evaluated",
      detail: redactText(evidence.reason, secrets),
    };
  }
  const failed = evidence.checks.filter((check) => !check.ok);
  if (evidence.pass && failed.length === 0) {
    return { name: "app_state", outcome: "pass", detail: "all app-state checks passed" };
  }
  const detail =
    failed.length > 0
      ? `failed: ${failed
          .map((check) => (check.detail ? `${check.name} (${check.detail})` : check.name))
          .join(", ")}`
      : "checker reported pass=false";
  return {
    name: "app_state",
    outcome: "fail",
    detail: redactText(detail, secrets),
  };
}
