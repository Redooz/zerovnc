import type { CheckResult } from "./result.ts";

export type AppStateEvidence =
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "checked"; readonly pass: boolean; readonly checks: readonly { name: string; ok: boolean }[] };

export function gradeAppState(evidence: AppStateEvidence): CheckResult {
  if (evidence.kind === "unavailable") {
    return { name: "app_state", outcome: "not_evaluated", detail: evidence.reason };
  }
  const failed = evidence.checks.filter((check) => !check.ok).map((check) => check.name);
  if (evidence.pass && failed.length === 0) {
    return { name: "app_state", outcome: "pass", detail: "all app-state checks passed" };
  }
  return {
    name: "app_state",
    outcome: "fail",
    detail: failed.length > 0 ? `failed: ${failed.join(", ")}` : "checker reported pass=false",
  };
}
