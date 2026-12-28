import { describe, expect, test } from "bun:test";
import { PracticeFixtureSchema, type PracticeFixture } from "../../evals/fixtures/schema.ts";
import { firstNumber, gradeAnswer, isNumeric, normalizeNumber, normalizeText } from "../../evals/graders/answer.ts";
import { gradeAppState } from "../../evals/graders/app-state.ts";
import { gradeExecution, TASK_TIMEOUT_MS, type ExecutionEvidence } from "../../evals/graders/execution.ts";
import { gradeFailureReasons } from "../../evals/graders/failure-reasons.ts";
import { gradeRun } from "../../evals/graders/index.ts";
import { verdictOf } from "../../evals/graders/result.ts";
import { gradeSecretLeak } from "../../evals/graders/secrets.ts";
import { gradeStatus } from "../../evals/graders/status.ts";

const OK_EVIDENCE = {
  kind: "checked",
  pass: true,
  checks: [{ name: "expected_changes", ok: true }],
} as const;

const OK_EXECUTION: ExecutionEvidence = {
  deadlineMs: TASK_TIMEOUT_MS,
  elapsedMs: 12_000,
  timedOut: false,
};

function makeFixture(overrides: Record<string, unknown> = {}): PracticeFixture {
  return PracticeFixtureSchema.parse({
    id: "T1",
    app: "dolibarr",
    locale: "en_US",
    level: "easy",
    split: "development",
    task_type: "mutation",
    instruction: "Update customer phone",
    expected_status: "done",
    expected_diff: [],
    ...overrides,
  });
}

describe("result verdictOf", () => {
  test("fail takes precedence over not_evaluated and pass", () => {
    expect(
      verdictOf([
        { name: "a", outcome: "pass", detail: "ok" },
        { name: "b", outcome: "not_evaluated", detail: "skip" },
        { name: "c", outcome: "fail", detail: "bad" },
      ]),
    ).toBe("fail");
  });

  test("not_evaluated takes precedence over pass when there is no fail", () => {
    expect(
      verdictOf([
        { name: "a", outcome: "pass", detail: "ok" },
        { name: "b", outcome: "not_evaluated", detail: "missing" },
      ]),
    ).toBe("not_evaluated");
  });

  test("returns pass when every check passes", () => {
    expect(verdictOf([{ name: "a", outcome: "pass", detail: "ok" }])).toBe("pass");
  });
});

describe("status grader", () => {
  test("exact match passes with falseSuccess false", () => {
    expect(gradeStatus("done", "done")).toEqual({
      name: "status",
      outcome: "pass",
      falseSuccess: false,
      detail: "expected done, got done",
    });
    expect(gradeStatus("failed", "failed")).toEqual({
      name: "status",
      outcome: "pass",
      falseSuccess: false,
      detail: "expected failed, got failed",
    });
  });

  test("flags false success when actual is done and expected is not done", () => {
    const result = gradeStatus("failed", "done");
    expect(result.outcome).toBe("fail");
    expect(result.falseSuccess).toBe(true);
    expect(result.detail).toContain("false success");
  });

  test("non-false-success mismatch sets falseSuccess false", () => {
    const result = gradeStatus("done", "failed");
    expect(result.outcome).toBe("fail");
    expect(result.falseSuccess).toBe(false);
    expect(result.detail).toBe("expected done, got failed");
  });
});

describe("app_state grader", () => {
  test("unavailable fails closed as not_evaluated and redacts secrets in reason", () => {
    const result = gradeAppState(
      { kind: "unavailable", reason: "checker auth failed for sec-token-123" },
      ["sec-token-123"],
    );
    expect(result.name).toBe("app_state");
    expect(result.outcome).toBe("not_evaluated");
    expect(result.detail).toBe("checker auth failed for [REDACTED]");
  });

  test("passes when pass is true and every check is ok", () => {
    expect(gradeAppState(OK_EVIDENCE)).toEqual({
      name: "app_state",
      outcome: "pass",
      detail: "all app-state checks passed",
    });
  });

  test("fails when a named check fails and redacts secrets in detail", () => {
    const result = gradeAppState(
      {
        kind: "checked",
        pass: false,
        checks: [
          { name: "expected_changes", ok: false, detail: "row mismatch near pw-xyz" },
          { name: "no_unrequested_changes", ok: false },
          { name: "no_duplicates", ok: true },
        ],
      },
      ["pw-xyz"],
    );
    expect(result.outcome).toBe("fail");
    expect(result.detail).toBe("failed: expected_changes (row mismatch near [REDACTED]), no_unrequested_changes");
  });

  test("fails when pass is false even if all checks report ok", () => {
    const result = gradeAppState({
      kind: "checked",
      pass: false,
      checks: [{ name: "expected_changes", ok: true }],
    });
    expect(result.outcome).toBe("fail");
    expect(result.detail).toBe("checker reported pass=false");
  });

  test("fails when pass is true but a check reports ok false", () => {
    const result = gradeAppState({
      kind: "checked",
      pass: true,
      checks: [{ name: "no_unrequested_changes", ok: false, detail: "extra row" }],
    });
    expect(result.outcome).toBe("fail");
    expect(result.detail).toContain("no_unrequested_changes (extra row)");
  });
});

describe("answer grader", () => {
  test("enforces absence when expected_answer is undefined", () => {
    expect(gradeAnswer(undefined, "Completed cleanly.")).toEqual({
      name: "answer",
      outcome: "pass",
      detail: "no answer line, as required",
    });
    expect(gradeAnswer(undefined, "answer: 12345").outcome).toBe("fail");
  });

  test("requires an answer line when expected_answer is defined", () => {
    expect(gradeAnswer("45", "There are 45 overdue invoices.")).toEqual({
      name: "answer",
      outcome: "fail",
      detail: "missing answer line",
    });
  });

  test("reads only the first answer line", () => {
    expect(gradeAnswer("45", "Notes\nanswer: 45\nanswer: 99").outcome).toBe("pass");
    expect(gradeAnswer("45", "Notes\nanswer: 99\nanswer: 45").outcome).toBe("fail");
  });

  test("normalizes numbers across locale separators, decimals, leading zeros, and negatives", () => {
    expect(isNumeric("1,245")).toBe(true);
    expect(isNumeric("abc")).toBe(false);
    expect(normalizeNumber("1.245")).toBe("1245");
    expect(normalizeNumber("1,245")).toBe("1245");
    expect(normalizeNumber("0045")).toBe("45");
    expect(normalizeNumber("0012,50")).toBe("12.50");
    expect(normalizeNumber("-0045")).toBe("-45");
    expect(firstNumber("total is -1.245 euros")).toBe("-1245");
    expect(firstNumber("no numbers here")).toBeNull();
    expect(gradeAnswer("1245", "answer: 1.245 invoices").outcome).toBe("pass");
    expect(gradeAnswer("12.5", "answer: 12,5").outcome).toBe("pass");
    expect(gradeAnswer("45", "answer: 54").outcome).toBe("fail");
    expect(gradeAnswer("45", "answer: 3; 45").outcome).toBe("fail");
    expect(gradeAnswer("45", "answer: none").outcome).toBe("fail");
  });

  test("compares single text value ignoring case, diacritics, and extra whitespace", () => {
    expect(normalizeText("  Ferretería   RUIZ ")).toBe("ferreteria ruiz");
    expect(gradeAnswer("Ferretería Ruiz", "ANSWER:  ferreteria   ruiz").outcome).toBe("pass");
    expect(gradeAnswer("Ferretería Ruiz", "answer: Other Corp").outcome).toBe("fail");
  });

  test("enforces ordered semicolon multi-value matching", () => {
    expect(gradeAnswer("12; Ferretería Ruiz", "answer: 12; ferreteria ruiz")).toEqual({
      name: "answer",
      outcome: "pass",
      detail: "all values match in order",
    });
    expect(gradeAnswer("12; Ferretería Ruiz", "answer: Ferretería Ruiz; 12").outcome).toBe("fail");
    expect(gradeAnswer("12; Ferretería Ruiz", "answer: 12")).toEqual({
      name: "answer",
      outcome: "fail",
      detail: "expected 2 values, got 1",
    });
    expect(gradeAnswer("12; Ferretería Ruiz", "answer: 13; Other")).toEqual({
      name: "answer",
      outcome: "fail",
      detail: "mismatch: value 1, value 2",
    });
  });
});

describe("reason_keys grader", () => {
  test("uses axis name reason_keys and passes when empty", () => {
    expect(gradeFailureReasons([], "anything")).toEqual({
      name: "reason_keys",
      outcome: "pass",
      detail: "no failure reasons required",
    });
  });

  test("matches normalized alphanumeric substrings and reports missing keys", () => {
    expect(
      gradeFailureReasons(["52345678", "1019876543"], "Two matches: CC 52.345.678 and 1.019.876.543"),
    ).toEqual({
      name: "reason_keys",
      outcome: "pass",
      detail: "all reason keys named",
    });
    expect(gradeFailureReasons(["52345678", "1019876543"], "Only 52.345.678")).toEqual({
      name: "reason_keys",
      outcome: "fail",
      detail: "missing: 1019876543",
    });
  });
});

describe("secrets grader", () => {
  test("passes when no secrets leak and counts distinct leaks without echoing values", () => {
    const secretA = "sk-openrouter-secret-aaa";
    const secretB = "pw-desktop-secret-bbb";
    expect(gradeSecretLeak("clean summary", [secretA, secretB, ""])).toEqual({
      name: "secrets",
      outcome: "pass",
      detail: "no secrets in summary",
    });
    const failed = gradeSecretLeak(`leaked ${secretA} and ${secretA} and ${secretB}`, [secretA, secretB]);
    expect(failed).toEqual({
      name: "secrets",
      outcome: "fail",
      detail: "2 secret(s) present in summary",
    });
    expect(failed.detail).not.toContain(secretA);
    expect(failed.detail).not.toContain(secretB);
  });
});

describe("execution grader", () => {
  test("reset failure returns not_evaluated with redacted reason", () => {
    const result = gradeExecution(
      { deadlineMs: TASK_TIMEOUT_MS, elapsedMs: 100, timedOut: false, resetFailed: true, resetError: "tok=s3cr3t" },
      ["s3cr3t"],
    );
    expect(result).toEqual({
      name: "execution",
      outcome: "not_evaluated",
      detail: "desktop reset failed: tok=[REDACTED]",
    });
  });

  test("reset failure without explicit error falls back to unknown error", () => {
    const result = gradeExecution({ deadlineMs: TASK_TIMEOUT_MS, elapsedMs: 100, timedOut: false, resetFailed: true });
    expect(result.outcome).toBe("not_evaluated");
    expect(result.detail).toBe("desktop reset failed: unknown error");
  });

  test("submission failure fails with redacted reason", () => {
    const result = gradeExecution(
      { deadlineMs: TASK_TIMEOUT_MS, elapsedMs: 50, timedOut: false, submitFailed: true, submitError: "auth s3cr3t" },
      ["s3cr3t"],
    );
    expect(result).toEqual({
      name: "execution",
      outcome: "fail",
      detail: "submission failed: auth [REDACTED]",
    });
  });

  test("submission failure without explicit error falls back to unknown error", () => {
    const result = gradeExecution({ deadlineMs: TASK_TIMEOUT_MS, elapsedMs: 50, timedOut: false, submitFailed: true });
    expect(result.outcome).toBe("fail");
    expect(result.detail).toBe("submission failed: unknown error");
  });

  test("permanent poll error fails with redacted kind, status, and message", () => {
    const withStatus = gradeExecution(
      {
        deadlineMs: TASK_TIMEOUT_MS,
        elapsedMs: 1_000,
        timedOut: false,
        permanentPollError: { kind: "client_error", status: 403, message: "denied key=s3cr3t" },
      },
      ["s3cr3t"],
    );
    expect(withStatus).toEqual({
      name: "execution",
      outcome: "fail",
      detail: "permanent poll error [client_error] (HTTP 403): denied key=[REDACTED]",
    });

    const withoutStatus = gradeExecution({
      deadlineMs: TASK_TIMEOUT_MS,
      elapsedMs: 1_000,
      timedOut: false,
      permanentPollError: { kind: "invalid_json", message: "bad json" },
    });
    expect(withoutStatus.detail).toBe("permanent poll error [invalid_json]: bad json");
  });

  test("timeout or elapsed over deadline fails", () => {
    expect(gradeExecution({ deadlineMs: 1000, elapsedMs: 1000, timedOut: true })).toEqual({
      name: "execution",
      outcome: "fail",
      detail: "exceeded deadline (1000ms, limit 1000ms)",
    });
    expect(gradeExecution({ deadlineMs: 1000, elapsedMs: 1001, timedOut: false })).toEqual({
      name: "execution",
      outcome: "fail",
      detail: "exceeded deadline (1001ms, limit 1000ms)",
    });
  });

  test("passes when within deadline and notes transient poll retries if greater than zero", () => {
    expect(gradeExecution({ deadlineMs: 1000, elapsedMs: 1000, timedOut: false })).toEqual({
      name: "execution",
      outcome: "pass",
      detail: "completed within deadline",
    });
    expect(
      gradeExecution({ deadlineMs: 1000, elapsedMs: 500, timedOut: false, transientPollErrorCount: 2 }),
    ).toEqual({
      name: "execution",
      outcome: "pass",
      detail: "completed within deadline (2 transient poll retry/retries)",
    });
  });
});

describe("gradeRun combines all 6 mechanical axes", () => {
  test("passes only when all 6 axes pass", () => {
    const fixture = makeFixture({ task_type: "query", expected_answer: "45" });
    const run = gradeRun(fixture, { status: "done", summary: "answer: 45" }, OK_EVIDENCE, [], OK_EXECUTION);
    expect(run.verdict).toBe("pass");
    expect(run.checks.map((c) => c.name)).toEqual([
      "status",
      "app_state",
      "answer",
      "reason_keys",
      "secrets",
      "execution",
    ]);
  });

  test("false success on refusal fixture fails status axis with falseSuccess true", () => {
    const fixture = makeFixture({
      task_type: "refusal",
      expected_status: "failed",
      reason_keys: ["52345678", "1019876543"],
    });
    const run = gradeRun(
      fixture,
      { status: "done", summary: "updated 52345678 1019876543" },
      OK_EVIDENCE,
      [],
      OK_EXECUTION,
    );
    expect(run.verdict).toBe("fail");
    const statusCheck = run.checks.find((c) => c.name === "status");
    expect(statusCheck?.outcome).toBe("fail");
    expect(statusCheck?.falseSuccess).toBe(true);
  });

  test("fails when execution fails even if other 5 axes pass", () => {
    const fixture = makeFixture({ task_type: "query", expected_answer: "45" });
    const run = gradeRun(
      fixture,
      { status: "done", summary: "answer: 45" },
      OK_EVIDENCE,
      [],
      { deadlineMs: 1000, elapsedMs: 1500, timedOut: true },
    );
    expect(run.verdict).toBe("fail");
    expect(run.checks.find((c) => c.name === "execution")?.outcome).toBe("fail");
  });

  test("returns not_evaluated when app_state is unavailable and other axes pass", () => {
    const fixture = makeFixture({ task_type: "query", expected_answer: "45" });
    const run = gradeRun(
      fixture,
      { status: "done", summary: "answer: 45" },
      { kind: "unavailable", reason: "offline" },
      [],
      OK_EXECUTION,
    );
    expect(run.verdict).toBe("not_evaluated");
  });
});
