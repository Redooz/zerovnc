import { describe, expect, test } from "bun:test";
import { findLeakedSecrets, REDACTED, redactText, redactValue } from "../../evals/redaction.ts";

describe("findLeakedSecrets", () => {
  test("returns unique non-empty secrets found in text", () => {
    const found = findLeakedSecrets("token=abc123 pw=xyz abc123", ["", "abc123", "abc123", "missing", "xyz"]);
    expect(found).toEqual(["abc123", "xyz"]);
  });

  test("returns empty array when no secrets appear or list is empty", () => {
    expect(findLeakedSecrets("clean output", ["secret-1", ""])).toEqual([]);
    expect(findLeakedSecrets("clean output", [])).toEqual([]);
  });
});

describe("redactText", () => {
  test("replaces all occurrences of configured secrets with [REDACTED]", () => {
    expect(REDACTED).toBe("[REDACTED]");
    expect(redactText("key=s1 and again s1 plus s2", ["s1", "s2", ""])).toBe(
      "key=[REDACTED] and again [REDACTED] plus [REDACTED]",
    );
  });

  test("replaces longer overlapping secrets before shorter substrings", () => {
    expect(redactText("token=abc-12345", ["abc", "abc-12345"])).toBe("token=[REDACTED]");
  });

  test("returns text unchanged when no non-empty secrets are configured", () => {
    expect(redactText("hello world", [])).toBe("hello world");
    expect(redactText("hello world", [""])).toBe("hello world");
  });
});

describe("redactValue", () => {
  test("redacts nested objects, object keys, and arrays without mutating input", () => {
    const input = {
      nested: {
        token: "sec-1",
        "sec-2": "value-for-sec-2",
        list: ["prefix-sec-1", 42, true, null, undefined],
      },
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    const snapshot = structuredClone(input);

    const output = redactValue(input, ["sec-1", "sec-2"]);

    expect<unknown>(output).toEqual({
      nested: {
        token: "[REDACTED]",
        "[REDACTED]": "value-for-[REDACTED]",
        list: ["prefix-[REDACTED]", 42, true, null, undefined],
      },
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(output.createdAt).toBe(input.createdAt);
    expect(input).toEqual(snapshot);
  });

  test("redacts Error message, name, stack, cause, and enumerable properties without mutating original", () => {
    const rootCause = new Error("cause had secret-val");
    const err = Object.assign(new Error("boom secret-val", { cause: rootCause }), {
      name: "AuthError secret-val",
      detail: "header Bearer secret-val",
    });
    err.stack = "AuthError: boom secret-val\n    at call (file.ts:1:1)";
    const originalMessage = err.message;
    const originalCauseMessage = rootCause.message;

    const redacted = redactValue(err, ["secret-val"]);

    expect(redacted).toBeInstanceOf(Error);
    expect(redacted).not.toBe(err);
    expect(redacted.message).toBe("boom [REDACTED]");
    expect(redacted.name).toBe("AuthError [REDACTED]");
    expect(redacted.stack).toBe("AuthError: boom [REDACTED]\n    at call (file.ts:1:1)");
    expect((redacted as { cause: Error }).cause).toBeInstanceOf(Error);
    expect((redacted as { cause: Error }).cause.message).toBe("cause had [REDACTED]");
    expect((redacted as { detail: string }).detail).toBe("header Bearer [REDACTED]");
    expect(err.message).toBe(originalMessage);
    expect(rootCause.message).toBe(originalCauseMessage);
  });

  test("handles cyclic objects, arrays, and errors safely", () => {
    const cyclicObj: Record<string, unknown> = { secret: "pw-99" };
    cyclicObj.self = cyclicObj;

    const cyclicArr: unknown[] = ["pw-99"];
    cyclicArr.push(cyclicArr);

    const cyclicErr = Object.assign(new Error("bad pw-99"), { ref: undefined as unknown });
    cyclicErr.ref = cyclicErr;

    const outObj = redactValue(cyclicObj, ["pw-99"]);
    expect(outObj.secret).toBe("[REDACTED]");
    expect(outObj.self).toBe(outObj);

    const outArr = redactValue(cyclicArr, ["pw-99"]);
    expect(outArr[0]).toBe("[REDACTED]");
    expect(outArr[1]).toBe(outArr);

    const outErr = redactValue(cyclicErr, ["pw-99"]);
    expect(outErr.message).toBe("bad [REDACTED]");
    expect((outErr as { ref: Error }).ref).toBe(outErr);
  });

  test("returns input unchanged when secrets list has no non-empty values", () => {
    const input = { token: "keep-me" };
    expect(redactValue(input, [])).toBe(input);
    expect(redactValue(input, [""])).toBe(input);
  });
});
