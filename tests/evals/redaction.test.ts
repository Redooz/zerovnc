import { describe, expect, test } from "bun:test";
import { countLeakedSecrets, REDACTED, redactText, redactValue } from "../../evals/redaction.ts";

describe("countLeakedSecrets", () => {
  test("counts unique non-empty secrets found in text", () => {
    expect(countLeakedSecrets("token=abc123 pw=xyz abc123", ["", "abc123", "abc123", "missing", "xyz"])).toBe(2);
  });

  test("returns zero when no secrets appear or list is empty", () => {
    expect(countLeakedSecrets("clean output", ["secret-1", ""])).toBe(0);
    expect(countLeakedSecrets("clean output", [])).toBe(0);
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

  test("replaces secrets in a single pass without corrupting the sentinel or interpreting regex metacharacters", () => {
    expect(redactText("RED and token=abc", ["RED", "abc"])).toBe("[REDACTED] and token=[REDACTED]");
    expect(redactText("E=secret", ["E", "secret"])).toBe("[REDACTED]=[REDACTED]");
    expect(redactText("key=a.b[c]+(d)? and axb", ["a.b[c]+(d)?"])).toBe("key=[REDACTED] and axb");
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

  test("redacts Error own secret key, primitive cause, and preserves __proto__ as own property", () => {
    const err = new Error("boom", { cause: "raw secret-val cause" });
    Object.defineProperty(err, "hdr-secret-val", {
      value: "v-secret-val",
      enumerable: true,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(err, "__proto__", {
      value: "proto-secret-val",
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const redacted = redactValue(err, ["secret-val"]);

    expect(redacted).toBeInstanceOf(Error);
    expect((redacted as { cause: unknown }).cause).toBe("raw [REDACTED] cause");
    expect(Object.getOwnPropertyDescriptor(redacted, "hdr-[REDACTED]")?.value).toBe("v-[REDACTED]");
    expect(Object.getOwnPropertyDescriptor(redacted, "__proto__")?.value).toBe("proto-[REDACTED]");
    expect(Object.getPrototypeOf(redacted)).toBe(Error.prototype);
  });

  test("redacts plain object __proto__ own property without mutating prototype", () => {
    const input = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(input, "__proto__", {
      value: { token: "pw-1" },
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const output = redactValue(input, ["pw-1"]);

    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(output, "__proto__")?.value).toEqual({ token: "[REDACTED]" });
    expect(Object.prototype.hasOwnProperty.call(output, "__proto__")).toBe(true);
  });

  test("redacts binary buffers, ArrayBuffers, and SharedArrayBuffers fail-closed", () => {
    expect<unknown>(redactValue(Buffer.from("secret-val"), ["secret-val"])).toBe(REDACTED);
    expect<unknown>(redactValue(new Uint8Array([1, 2, 3]), ["secret-val"])).toBe(REDACTED);
    expect<unknown>(redactValue(new ArrayBuffer(4), ["secret-val"])).toBe(REDACTED);
    expect<unknown>(redactValue(new SharedArrayBuffer(4), ["secret-val"])).toBe(REDACTED);
  });

  test("redacts URL to a string without percent-encoding the sentinel", () => {
    const url = new URL("https://user:secret-val@example.com/path?token=secret-val");
    const redacted = redactValue(url, ["secret-val"]);
    expect<unknown>(redacted).toBe("https://user:[REDACTED]@example.com/path?token=[REDACTED]");
  });

  test("redacts percent-encoded and form-encoded URL components", () => {
    const url = new URL(
      "https://u%40ser:p%40ss%3Aword%2F1@secret.example.com/sec%20ret/file?a=my+secret&b=a%2Bb&c=a%2Fb%3Dc#sec%20ret",
    );
    const redacted = redactValue(url, [
      "u@ser",
      "p@ss:word/1",
      "secret.example.com",
      "sec ret",
      "my secret",
      "a+b",
      "a/b=c",
    ]);
    expect<unknown>(redacted).toBe(
      "https://[REDACTED]:[REDACTED]@[REDACTED]/[REDACTED]/file?a=[REDACTED]&b=[REDACTED]&c=[REDACTED]#[REDACTED]",
    );

    const userColon = new URL("https://usr%3A1:my%20secret@example.com/");
    expect<unknown>(redactValue(userColon, ["usr:1", "my secret"])).toBe("https://[REDACTED]:[REDACTED]@example.com/");

    const userOnly = new URL("https://u%40ser@example.com/");
    expect<unknown>(redactValue(userOnly, ["u@ser"])).toBe("https://[REDACTED]@example.com/");

    const passOnly = new URL("https://:my%20secret@example.com/");
    expect<unknown>(redactValue(passOnly, ["my secret"])).toBe("https://:[REDACTED]@example.com/");

    const malformed = new URL("https://example.com/bad%ZZpath/secret-val");
    expect<unknown>(redactValue(malformed, ["secret-val"])).toBe("https://example.com/bad%ZZpath/[REDACTED]");
  });

  test("redacts non-hierarchical URLs with percent-encoding", () => {
    const mailto = new URL("mailto:user%20secret@example.com");
    expect<unknown>(redactValue(mailto, ["user secret"])).toBe("mailto:[REDACTED]@example.com");
  });

  test("redacts Map and Set keys, values, and cycles without mutating inputs", () => {
    const map = new Map<unknown, unknown>([["key-sec-1", "val-sec-1"]]);
    map.set("self", map);
    const set = new Set<unknown>(["item-sec-1"]);
    set.add(set);

    const outMap = redactValue(map, ["sec-1"]);
    expect(outMap).toBeInstanceOf(Map);
    expect(outMap).not.toBe(map);
    expect(outMap.get("key-[REDACTED]")).toBe("val-[REDACTED]");
    expect(outMap.get("self")).toBe(outMap);
    expect(map.get("key-sec-1")).toBe("val-sec-1");

    const outSet = redactValue(set, ["sec-1"]);
    expect(outSet).toBeInstanceOf(Set);
    expect(outSet).not.toBe(set);
    expect(outSet.has("item-[REDACTED]")).toBe(true);
    expect(outSet.has(outSet)).toBe(true);
    expect(set.has("item-sec-1")).toBe(true);
  });

  test("returns input unchanged when secrets list has no non-empty values", () => {
    const input = { token: "keep-me" };
    expect(redactValue(input, [])).toBe(input);
    expect(redactValue(input, [""])).toBe(input);
  });
});
