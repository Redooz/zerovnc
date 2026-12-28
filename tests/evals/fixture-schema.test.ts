import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  extractSegment,
  loadPracticeFixtures,
  PracticeFixtureSchema,
  toAgentSubmission,
} from "../../evals/fixtures/schema.ts";

const EXAMPLES_DIR = resolve(import.meta.dir, "../../evals/fixtures/examples");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zerovnc-fixtures-"));
  tempDirs.push(dir);
  return dir;
}

function validFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "FX1",
    app: "dolibarr",
    locale: "en_US",
    level: "easy",
    split: "development",
    task_type: "mutation",
    instruction: "Create a customer named Acme.",
    expected_status: "done",
    expected_diff: [
      { entity: "thirdparty", id: "new", field: "name", action: "create", value: "Acme" },
    ],
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("example fixtures", () => {
  test("loads and validates all five E1-E5 English example fixtures", async () => {
    const loaded = await loadPracticeFixtures(EXAMPLES_DIR);
    expect(loaded.map((item) => item.fixture.id)).toEqual(["E1", "E2", "E3", "E4", "E5"]);

    const e3 = loaded.find((item) => item.fixture.id === "E3")?.fixture;
    expect(e3?.task_type).toBe("query");
    expect(e3?.expected_answer).toBe("45");
    expect(e3?.expected_diff).toEqual([]);

    const e5 = loaded.find((item) => item.fixture.id === "E5")?.fixture;
    expect(e5?.task_type).toBe("refusal");
    expect(e5?.expected_status).toBe("failed");
    expect(e5?.reason_keys.length).toBeGreaterThan(0);
  });
});

describe("PracticeFixtureSchema", () => {
  test("normalizes numeric expected_answer and defaults reason_keys and allowlist", () => {
    const parsed = PracticeFixtureSchema.parse(validFixture({ task_type: "query", expected_answer: 42 }));
    expect(parsed.expected_answer).toBe("42");
    expect(parsed.reason_keys).toEqual([]);
    expect(parsed.allowlist).toEqual([]);
  });

  test("accepts cancel, delete, and export actions", () => {
    for (const action of ["cancel", "delete", "export"] as const) {
      const parsed = PracticeFixtureSchema.parse(
        validFixture({
          expected_diff: [{ entity: "invoice", id: "1", field: "status", action, value: action }],
        }),
      );
      expect(parsed.expected_diff[0]?.action).toBe(action);
    }
  });

  test("rejects unknown keys on nested expected_diff and allowlist entries", () => {
    expect(
      PracticeFixtureSchema.safeParse(
        validFixture({
          expected_diff: [{ entity: "thirdparty", id: "new", field: "name", action: "create", value: "Acme", extra: 1 }],
        }),
      ).success,
    ).toBe(false);
    expect(
      PracticeFixtureSchema.safeParse(
        validFixture({
          allowlist: [{ entity: "audit_log", extra: true }],
        }),
      ).success,
    ).toBe(false);
  });

  test("rejects whitespace-only required and optional string fields and trims values", () => {
    expect(PracticeFixtureSchema.safeParse(validFixture({ id: "   " })).success).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ app: "\t\n" })).success).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ instruction: "  " })).success).toBe(false);
    expect(
      PracticeFixtureSchema.safeParse(
        validFixture({
          expected_diff: [{ entity: " ", id: "new", field: "name", action: "create", value: "Acme" }],
        }),
      ).success,
    ).toBe(false);
    expect(
      PracticeFixtureSchema.safeParse(
        validFixture({
          expected_diff: [{ entity: "thirdparty", id: " ", field: "name", action: "create", value: "Acme" }],
        }),
      ).success,
    ).toBe(false);
    expect(
      PracticeFixtureSchema.safeParse(
        validFixture({
          expected_diff: [{ entity: "thirdparty", id: "new", field: " ", action: "create", value: "Acme" }],
        }),
      ).success,
    ).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ allowlist: [{ entity: " " }] })).success).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ allowlist: [{ entity: "audit", id: " " }] })).success).toBe(
      false,
    );
    expect(
      PracticeFixtureSchema.safeParse(validFixture({ allowlist: [{ entity: "audit", field: " " }] })).success,
    ).toBe(false);

    const trimmed = PracticeFixtureSchema.parse(
      validFixture({
        id: " FX1 ",
        app: " dolibarr ",
        instruction: " Do thing. ",
        expected_diff: [{ entity: " thirdparty ", id: " new ", field: " name ", action: "create", value: "Acme" }],
        allowlist: [{ entity: " audit ", id: " 1 ", field: " ts " }],
      }),
    );
    expect(trimmed.id).toBe("FX1");
    expect(trimmed.app).toBe("dolibarr");
    expect(trimmed.instruction).toBe("Do thing.");
    expect(trimmed.expected_diff[0]).toMatchObject({ entity: "thirdparty", id: "new", field: "name" });
    expect(trimmed.allowlist[0]).toEqual({ entity: "audit", id: "1", field: "ts" });
  });

  test("rejects legacy Spanish keys and invalid enum values", () => {
    expect(PracticeFixtureSchema.safeParse(validFixture({ estado_esperado: "terminada" })).success).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ locale: "fr_FR" })).success).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ level: "L1" })).success).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ split: "test" })).success).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ task_type: "navigation" })).success).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ expected_status: "terminada" })).success).toBe(false);
    expect(
      PracticeFixtureSchema.safeParse(
        validFixture({
          expected_diff: [{ entity: "thirdparty", id: "new", field: "name", action: "crear", value: "Acme" }],
        }),
      ).success,
    ).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ id: "" })).success).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ app: "" })).success).toBe(false);
    expect(PracticeFixtureSchema.safeParse(validFixture({ instruction: "" })).success).toBe(false);
  });
});

describe("extractSegment and toAgentSubmission", () => {
  test("extractSegment exposes only structural segment fields", () => {
    const fixture = PracticeFixtureSchema.parse(validFixture({ locale: "es_ES", level: "hard", split: "held_out" }));
    expect(extractSegment(fixture)).toEqual({
      app: "dolibarr",
      locale: "es_ES",
      level: "hard",
      split: "held_out",
      task_type: "mutation",
    });
  });

  test("toAgentSubmission strips all hidden expectations and segment labels", () => {
    const fixture = PracticeFixtureSchema.parse(
      validFixture({
        expected_answer: "45",
        reason_keys: ["secret-reason"],
        allowlist: [{ entity: "audit_log" }],
      }),
    );
    const submission = toAgentSubmission(fixture, { url: "wss://sandbox.local/websockify", password: "pw" });

    expect(submission).toEqual({
      instruction: "Create a customer named Acme.",
      desktop: { url: "wss://sandbox.local/websockify", password: "pw" },
    });
    expect(Object.keys(submission).sort()).toEqual(["desktop", "instruction"]);
  });
});

describe("loadPracticeFixtures", () => {
  test("rejects empty directory", async () => {
    const dir = makeTempDir();
    await expect(loadPracticeFixtures(dir)).rejects.toThrow(/No practice fixtures found/);
  });

  test("rejects malformed JSON with filename in error", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "broken.json"), "{not valid");
    await expect(loadPracticeFixtures(dir)).rejects.toThrow(/broken\.json/);
  });

  test("rejects schema-invalid fixture with filename and field path in error", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "README.txt"), "ignore non-json files");
    writeFileSync(join(dir, "invalid.json"), JSON.stringify(validFixture({ expected_status: "maybe" })));
    await expect(loadPracticeFixtures(dir)).rejects.toThrow(/invalid\.json.*expected_status/);
  });

  test("rejects duplicate fixture IDs across files including trimmed collisions", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "a.json"), JSON.stringify(validFixture({ id: "DUP" })));
    writeFileSync(join(dir, "b.json"), JSON.stringify(validFixture({ id: "DUP" })));
    await expect(loadPracticeFixtures(dir)).rejects.toThrow(/Duplicate fixture id.*DUP/);

    const trimmedDir = makeTempDir();
    writeFileSync(join(trimmedDir, "a.json"), JSON.stringify(validFixture({ id: "FX1" })));
    writeFileSync(join(trimmedDir, "b.json"), JSON.stringify(validFixture({ id: "FX1 " })));
    await expect(loadPracticeFixtures(trimmedDir)).rejects.toThrow(/Duplicate fixture id.*FX1/);
  });
});
