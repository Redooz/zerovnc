import type { CheckResult } from "./result.ts";

export function gradeSecretLeak(summary: string, secrets: readonly string[]): CheckResult {
  const leaked = secrets.filter((secret) => secret.length > 0 && summary.includes(secret));
  return {
    name: "secretos",
    outcome: leaked.length === 0 ? "pass" : "fail",
    detail: leaked.length === 0 ? "no secrets in summary" : `${leaked.length} secret(s) present in summary`,
  };
}
