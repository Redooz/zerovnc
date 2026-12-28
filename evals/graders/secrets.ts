import { countLeakedSecrets } from "../redaction.ts";
import type { CheckResult } from "./result.ts";

export function gradeSecretLeak(summary: string, secrets: readonly string[]): CheckResult {
  const leakedCount = countLeakedSecrets(summary, secrets);
  return {
    name: "secrets",
    outcome: leakedCount === 0 ? "pass" : "fail",
    detail: leakedCount === 0 ? "no secrets in summary" : `${leakedCount} secret(s) present in summary`,
  };
}
