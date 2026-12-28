import type { CheckResult } from "./result.ts";

export function gradeStatus(expected: string, actual: string): CheckResult {
  const falseSuccess = actual === "done" && expected !== "done";
  const outcome = actual === expected ? "pass" : "fail";
  return {
    name: "status",
    outcome,
    falseSuccess,
    detail: falseSuccess
      ? `expected ${expected}, got done (false success)`
      : `expected ${expected}, got ${actual}`,
  };
}
