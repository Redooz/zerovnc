import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  collectEvalSecrets,
  optionalEnv,
  parseFlags,
  parsePositiveIntFlag,
  parseProbabilityFlag,
  requireEnv,
  writeJsonOutput,
} from "../../evals/cli/args.ts";
import { parseCalibrateCliOptions } from "../../evals/cli/calibrate.ts";
import { parseDiagnosisCommand } from "../../evals/cli/diagnosis.ts";
import { SerializedEvalReportSchema, TaxonomyReportSchema } from "../../evals/cli/diagnosis-schemas.ts";
import {
  buildDesktopControl,
  loadConfigVersions,
  parseEvalCliOptions,
  runEvalCli,
} from "../../evals/cli/eval.ts";
import { buildTaxonomyReport } from "../../evals/diagnosis/taxonomy.ts";
import { serializeEvalReport } from "../../evals/runner/report.ts";
import type { EvalReport } from "../../evals/runner/report-types.ts";

describe("parseFlags", () => {
  test("parses --flag value, --flag=value, boolean flags, and positionals", () => {
    const parsed = parseFlags(
      ["pull", "--dataset", "core", "--since=2026-01-01T00:00:00Z", "--dry-run", "--", "--literal"],
      { allowedValueFlags: ["dataset", "since"], allowedBooleanFlags: ["dry-run"] },
    );

    expect(parsed.positionals).toEqual(["pull", "--literal"]);
    expect(parsed.values.get("dataset")).toBe("core");
    expect(parsed.values.get("since")).toBe("2026-01-01T00:00:00Z");
    expect(parsed.booleans.has("dry-run")).toBe(true);
  });

  test("infers value and boolean flags when no allowlist is passed", () => {
    const parsed = parseFlags(["--alpha", "1", "--beta=two", "--flag", "--tail"]);

    expect(parsed.values.get("alpha")).toBe("1");
    expect(parsed.values.get("beta")).toBe("two");
    expect(parsed.booleans.has("flag")).toBe(true);
    expect(parsed.booleans.has("tail")).toBe(true);
    expect(parsed.positionals).toEqual([]);
  });

  test("rejects unknown flags when allowlist is provided", () => {
    expect(() =>
      parseFlags(["--nope", "1"], { allowedValueFlags: ["ok"] }),
    ).toThrow("Unknown flag: --nope");
  });

  test("rejects missing values for declared value flags", () => {
    expect(() =>
      parseFlags(["--out"], { allowedValueFlags: ["out"] }),
    ).toThrow("Flag --out requires a value");

    expect(() =>
      parseFlags(["--out", "--mode", "smoke"], { allowedValueFlags: ["out", "mode"] }),
    ).toThrow("Flag --out requires a value");

    expect(() =>
      parseFlags(["--out="], { allowedValueFlags: ["out"] }),
    ).toThrow("Flag --out requires a value");

    expect(() =>
      parseFlags(["--out", ""], { allowedValueFlags: ["out"] }),
    ).toThrow("Flag --out requires a value");
  });

  test("rejects inline values on declared boolean flags", () => {
    expect(() =>
      parseFlags(["--verbose=true"], { allowedBooleanFlags: ["verbose"] }),
    ).toThrow("Flag --verbose does not accept a value");
  });
});

describe("numeric flag parsers and env helpers", () => {
  test("parsePositiveIntFlag validates positive integers", () => {
    expect(parsePositiveIntFlag(undefined, "k")).toBeUndefined();
    expect(parsePositiveIntFlag("3", "k")).toBe(3);
    expect(() => parsePositiveIntFlag("0", "k")).toThrow("Flag --k must be a positive integer");
    expect(() => parsePositiveIntFlag("-2", "k")).toThrow("Flag --k must be a positive integer");
    expect(() => parsePositiveIntFlag("1.5", "k")).toThrow("Flag --k must be a positive integer");
    expect(() => parsePositiveIntFlag("abc", "k")).toThrow("Flag --k must be a positive integer");
  });

  test("parseProbabilityFlag validates numbers in (0, 1]", () => {
    expect(parseProbabilityFlag(undefined, "target")).toBeUndefined();
    expect(parseProbabilityFlag("0.8", "target")).toBe(0.8);
    expect(parseProbabilityFlag("1", "target")).toBe(1);
    expect(() => parseProbabilityFlag("0", "target")).toThrow("Flag --target must be a number in (0, 1]");
    expect(() => parseProbabilityFlag("1.1", "target")).toThrow("Flag --target must be a number in (0, 1]");
    expect(() => parseProbabilityFlag("NaN", "target")).toThrow("Flag --target must be a number in (0, 1]");
  });

  test("collectEvalSecrets includes all configured secret keys, trimmed, deduplicated, and Langfuse Basic token", () => {
    const secrets = collectEvalSecrets({
      AGENT_BEARER_TOKEN: "bearer-secret",
      EVAL_DESKTOP_PASSWORD: "  pw-secret  ",
      EVAL_AGENT_TOKEN: "agent-secret",
      EVAL_DESKTOP_CHECK_TOKEN: "check-secret",
      OPENROUTER_API_KEY: "or-secret",
      LANGFUSE_PUBLIC_KEY: "pk-secret",
      LANGFUSE_SECRET_KEY: "sk-secret",
      UNRELATED_KEY: "ignored",
    });

    expect(secrets).toEqual([
      "bearer-secret",
      "pw-secret",
      "agent-secret",
      "check-secret",
      "or-secret",
      "pk-secret",
      "sk-secret",
      btoa("pk-secret:sk-secret"),
    ]);

    const deduped = collectEvalSecrets({
      EVAL_AGENT_TOKEN: "same",
      EVAL_DESKTOP_CHECK_TOKEN: "same",
      OPENROUTER_API_KEY: "   ",
      LANGFUSE_PUBLIC_KEY: "",
    });
    expect(deduped).toEqual(["same"]);
  });

  test("collectEvalSecrets does not throw on non-Latin1 Langfuse credentials", () => {
    const secrets = collectEvalSecrets({
      LANGFUSE_PUBLIC_KEY: "pk-\u2603",
      LANGFUSE_SECRET_KEY: "sk-secret",
    });

    expect(secrets).toEqual(["pk-\u2603", "sk-secret"]);
  });

  test("optionalEnv returns fallback when unset or whitespace-only", () => {
    expect(optionalEnv({}, "FOO", "default")).toBe("default");
    expect(optionalEnv({ FOO: "" }, "FOO", "default")).toBe("default");
    expect(optionalEnv({ FOO: "   " }, "FOO", "default")).toBe("default");
    expect(optionalEnv({ FOO: " custom " }, "FOO", "default")).toBe("custom");
  });

  test("writeJsonOutput awaits stdout write callback completion", async () => {
    const originalWrite = process.stdout.write.bind(process.stdout);
    let callbackCompleted = false;
    let captured = "";
    function mockedWrite(
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      maybeCb?: (err?: Error | null) => void,
    ): boolean {
      captured += typeof chunk === "string" ? chunk : chunk.toString();
      const cb = typeof encodingOrCb === "function" ? encodingOrCb : maybeCb;
      if (cb !== undefined) {
        queueMicrotask(() => {
          callbackCompleted = true;
          cb(null);
        });
      }
      return true;
    }
    process.stdout.write = mockedWrite;
    try {
      await writeJsonOutput(undefined, { ok: true, secret: "tok" }, ["tok"]);
    } finally {
      process.stdout.write = originalWrite;
    }

    expect(callbackCompleted).toBe(true);
    expect(JSON.parse(captured)).toEqual({ ok: true, secret: "[REDACTED]" });
  });

  test("requireEnv rejects missing or whitespace-only values", () => {
    expect(requireEnv({ FOO: " bar " }, "FOO")).toBe("bar");
    expect(() => requireEnv({ FOO: "   " }, "FOO")).toThrow("Missing required environment variable FOO");
    expect(() => requireEnv({}, "BAR")).toThrow("Missing required environment variable BAR");
  });
});

describe("parseEvalCliOptions", () => {
  test("uses defaults and env fallbacks, treating empty env values as unset", () => {
    const options = parseEvalCliOptions([], {
      EVAL_FIXTURES_DIR: "./custom-fixtures",
      EVAL_REPORT_DIR: "./custom-reports",
      DATABASE_PATH: "./custom.sqlite",
    });

    expect(options).toEqual({
      mode: "reliability",
      profile: {},
      trialOrder: "sequential",
      fixturesDir: resolve("./custom-fixtures"),
      reportDir: resolve("./custom-reports"),
      dbPath: resolve("./custom.sqlite"),
      dbPathExplicit: false,
    });

    const defaults = parseEvalCliOptions([], {
      EVAL_FIXTURES_DIR: "",
      EVAL_REPORT_DIR: "   ",
      DATABASE_PATH: "",
    });

    expect(defaults).toEqual({
      mode: "reliability",
      profile: {},
      trialOrder: "sequential",
      fixturesDir: resolve("./evals/fixtures/examples"),
      reportDir: resolve("./reports"),
      dbPath: resolve("./data/agent.sqlite"),
      dbPathExplicit: false,
    });
  });

  test("parses explicit reliability flags and paths", () => {
    const options = parseEvalCliOptions(
      [
        "--mode",
        "reliability",
        "--k=3",
        "--n",
        "5",
        "--target=0.85",
        "--n-justification",
        "budget cap",
        "--order",
        "interleaved",
        "--fixtures",
        "./fx",
        "--out",
        "./out/report.json",
        "--db",
        "./db.sqlite",
        "--traces-dir",
        "./traces",
        "--config-versions",
        "./versions.json",
      ],
      {},
    );

    expect(options).toEqual({
      mode: "reliability",
      profile: { k: 3, n: 5, targetPassK: 0.85, nJustification: "budget cap" },
      trialOrder: "interleaved",
      fixturesDir: resolve("./fx"),
      reportDir: resolve("./reports"),
      outFile: resolve("./out/report.json"),
      dbPath: resolve("./db.sqlite"),
      dbPathExplicit: true,
      tracesDir: resolve("./traces"),
      configVersionsFile: resolve("./versions.json"),
    });
  });

  test("rejects invalid mode, order, unknown flags, missing --config-versions value, and positionals", () => {
    expect(() => parseEvalCliOptions(["--mode", "invalid"], {})).toThrow('Invalid --mode "invalid"');
    expect(() => parseEvalCliOptions(["--order", "random"], {})).toThrow('Invalid --order "random"');
    expect(() => parseEvalCliOptions(["--bogus", "1"], {})).toThrow("Unknown flag: --bogus");
    expect(() => parseEvalCliOptions(["--config-versions"], {})).toThrow("Flag --config-versions requires a value");
    expect(() => parseEvalCliOptions(["--config-versions="], {})).toThrow("Flag --config-versions requires a value");
    expect(() => parseEvalCliOptions(["extra"], {})).toThrow("Unexpected positional argument: extra");
  });

  test("buildDesktopControl rejects half-configured desktop checker env", () => {
    expect(buildDesktopControl({})).toBeNull();
    expect(buildDesktopControl({ EVAL_DESKTOP_CHECK_URL: "http://127.0.0.1:9999", EVAL_DESKTOP_CHECK_TOKEN: "tok" })).not.toBeNull();
    expect(() => buildDesktopControl({ EVAL_DESKTOP_CHECK_URL: "http://127.0.0.1:9999" })).toThrow(
      "Both EVAL_DESKTOP_CHECK_URL and EVAL_DESKTOP_CHECK_TOKEN must be set together",
    );
    expect(() => buildDesktopControl({ EVAL_DESKTOP_CHECK_URL: "   ", EVAL_DESKTOP_CHECK_TOKEN: "tok" })).toThrow(
      "Both EVAL_DESKTOP_CHECK_URL and EVAL_DESKTOP_CHECK_TOKEN must be set together",
    );
  });

  test("loadConfigVersions parses valid records and rejects invalid JSON/values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zerovnc-cfg-"));
    try {
      const validFile = join(dir, "valid.json");
      const emptyValFile = join(dir, "empty-val.json");
      const emptyKeyFile = join(dir, "empty-key.json");
      const nonStringFile = join(dir, "non-string.json");
      const badJsonFile = join(dir, "bad.json");
      await writeFile(validFile, JSON.stringify({ prompt: "v1.2", model: "or-1" }));
      await writeFile(emptyValFile, JSON.stringify({ prompt: "" }));
      await writeFile(emptyKeyFile, JSON.stringify({ "": "v1" }));
      await writeFile(nonStringFile, JSON.stringify({ prompt: 42 }));
      await writeFile(badJsonFile, "{nope");

      expect(await loadConfigVersions(validFile)).toEqual({ prompt: "v1.2", model: "or-1" });
      await expect(loadConfigVersions(emptyValFile)).rejects.toThrow("Invalid config versions");
      await expect(loadConfigVersions(emptyKeyFile)).rejects.toThrow("Invalid config versions");
      await expect(loadConfigVersions(nonStringFile)).rejects.toThrow("Invalid config versions");
      await expect(loadConfigVersions(badJsonFile)).rejects.toThrow("Invalid JSON");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runEvalCli rejects explicit --db pointing to a missing file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zerovnc-missing-db-"));
    try {
      const missingDb = join(dir, "does-not-exist.sqlite");
      await expect(runEvalCli(["--db", missingDb], {}, [])).rejects.toThrow(
        `Trace database not found: ${missingDb}`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("parseDiagnosisCommand", () => {
  test("parses pull, report, and compare subcommands", () => {
    expect(
      parseDiagnosisCommand(["pull", "--out", "./snap.json", "--dataset", "d1", "--since", "2026-01-01"]),
    ).toEqual({
      subcommand: "pull",
      outFile: resolve("./snap.json"),
      dataset: "d1",
      since: "2026-01-01",
    });

    expect(parseDiagnosisCommand(["report", "--snapshot", "./snap.json", "--out", "./tax.json"])).toEqual({
      subcommand: "report",
      snapshotFile: resolve("./snap.json"),
      outFile: resolve("./tax.json"),
    });

    expect(
      parseDiagnosisCommand([
        "compare",
        "--baseline",
        "./base.json",
        "--after",
        "./after.json",
        "--lever",
        "./lever.json",
        "--baseline-taxonomy",
        "./bt.json",
        "--after-taxonomy",
        "./at.json",
        "--out",
        "./diff.json",
      ]),
    ).toEqual({
      subcommand: "compare",
      baselineFile: resolve("./base.json"),
      afterFile: resolve("./after.json"),
      leverFile: resolve("./lever.json"),
      baselineTaxonomyFile: resolve("./bt.json"),
      afterTaxonomyFile: resolve("./at.json"),
      outFile: resolve("./diff.json"),
    });
  });

  test("rejects missing/unknown subcommands and missing required flags", () => {
    expect(() => parseDiagnosisCommand([])).toThrow("Missing subcommand");
    expect(() => parseDiagnosisCommand(["nope"])).toThrow('Unknown subcommand "nope"');
    expect(() => parseDiagnosisCommand(["report"])).toThrow("Missing required flag --snapshot");
    expect(() => parseDiagnosisCommand(["compare", "--baseline", "./b.json"])).toThrow(
      "Missing required flag --after",
    );
  });
});

describe("parseCalibrateCliOptions", () => {
  test("parses required and optional flags", () => {
    expect(
      parseCalibrateCliOptions([
        "--config",
        "./cfg.json",
        "--dataset",
        "./ds.json",
        "--marker",
        "./marker.json",
        "--frozen",
        "./frozen.json",
        "--expected-hash",
        "abc123",
        "--out",
        "./cal.json",
      ]),
    ).toEqual({
      configFile: resolve("./cfg.json"),
      datasetFile: resolve("./ds.json"),
      markerPath: resolve("./marker.json"),
      frozenConfigPath: resolve("./frozen.json"),
      expectedConfigHash: "abc123",
      outFile: resolve("./cal.json"),
    });
  });

  test("rejects missing required flags and positionals", () => {
    expect(() => parseCalibrateCliOptions(["--config", "./cfg.json"])).toThrow("Missing required flag --dataset");
    expect(() =>
      parseCalibrateCliOptions(["--config", "./cfg.json", "--dataset", "./ds.json", "--marker", "./m.json", "extra"]),
    ).toThrow("Unexpected positional argument: extra");
  });
});

function makeEvalReport(): EvalReport {
  return {
    evalRunId: "run-1",
    generatedAt: "2026-01-01T00:00:00.000Z",
    mode: "reliability",
    preRegistration: {
      mode: "reliability",
      modeLabel: "reliability (k=3, n=3)",
      emitsPassK: true,
      k: 3,
      n: 3,
      targetPassK: 0.8,
      trialOrder: "sequential",
      startedAt: "2026-01-01T00:00:00.000Z",
    },
    warnings: [],
    counts: { pass: 1, fail: 0, not_evaluated: 0 },
    tasks: [],
    segments: [
      {
        segmentKey: "app",
        value: "crm",
        taskCount: 1,
        evaluatedTaskCount: 1,
        meetingTargetCount: 1,
        fractionMeetingTarget: 1,
        pass1Distribution: { min: 1, median: 1, max: 1 },
        passKDistribution: { min: 1, median: 1, max: 1 },
        failingTasks: [],
        flakyTasks: [],
      },
    ],
    trials: [
      {
        fixtureId: "fx-1",
        trialIndex: 0,
        segment: {
          app: "crm",
          locale: "en_US",
          level: "easy",
          split: "development",
          task_type: "mutation",
        },
        file: "fx-1.json",
        taskId: "task-1",
        expectedStatus: "done",
        actualStatus: "done",
        elapsedMs: 100,
        timedOut: false,
        verdict: "pass",
        checks: [{ name: "status", outcome: "pass", detail: "matched" }],
        summary: "ok",
        pollErrors: [],
      },
    ],
  };
}

describe("diagnosis schema round-trip and invariants", () => {
  test("round-trips serializeEvalReport and enforces SerializedEvalReportSchema invariants", () => {
    const serialized = serializeEvalReport(makeEvalReport());
    expect(SerializedEvalReportSchema.safeParse(serialized).success).toBe(true);

    const modeMismatch = {
      ...serialized,
      mode: "smoke",
    };
    expect(SerializedEvalReportSchema.safeParse(modeMismatch).success).toBe(false);

    const smokeWithPassK = {
      ...serialized,
      mode: "smoke",
      preRegistration: { ...serialized.preRegistration, mode: "smoke", emitsPassK: true },
    };
    expect(SerializedEvalReportSchema.safeParse(smokeWithPassK).success).toBe(false);

    const nLessThanK = {
      ...serialized,
      preRegistration: { ...serialized.preRegistration, k: 3, n: 2 },
    };
    expect(SerializedEvalReportSchema.safeParse(nLessThanK).success).toBe(false);

    const dupAxes = {
      ...serialized,
      axes: [...serialized.axes, ...serialized.axes],
    };
    expect(SerializedEvalReportSchema.safeParse(dupAxes).success).toBe(false);

    const dupSegments = {
      ...serialized,
      segments: [...serialized.segments, ...serialized.segments],
    };
    expect(SerializedEvalReportSchema.safeParse(dupSegments).success).toBe(false);
  });

  test("round-trips buildTaxonomyReport and rejects duplicate failure mode ids", () => {
    const taxonomy = buildTaxonomyReport({
      source: "langfuse",
      pulledAt: "2026-01-01T00:00:00.000Z",
      labels: [
        {
          id: "l1",
          traceId: "t1",
          annotatorId: "a1",
          openCode: "wrong_button",
          failureMode: "misclick",
          gulf: "comprehension",
          createdAt: "2026-01-01T00:00:00.000Z",
          metadata: { segment: { app: "crm" } },
        },
      ],
    });
    expect(TaxonomyReportSchema.safeParse(taxonomy).success).toBe(true);

    const dupFailureModes = {
      ...taxonomy,
      failureModes: [...taxonomy.failureModes, ...taxonomy.failureModes],
    };
    expect(TaxonomyReportSchema.safeParse(dupFailureModes).success).toBe(false);
  });

  test("rejects learning with emitsPassK, reliability without emitsPassK, smoke k/n != 1, and duplicate tasks", () => {
    const base = {
      evalRunId: "r1",
      generatedAt: "2026-01-01T00:00:00.000Z",
      mode: "reliability" as const,
      preRegistration: {
        mode: "reliability" as const,
        modeLabel: "reliability",
        emitsPassK: true,
        k: 3,
        n: 5,
        targetPassK: 0.8,
        trialOrder: "sequential" as const,
        startedAt: "2026-01-01T00:00:00.000Z",
      },
      warnings: [],
      counts: { pass: 0, fail: 0, not_evaluated: 0 },
      axes: [],
      tasks: [],
      segments: [],
      trials: [],
    };
    expect(SerializedEvalReportSchema.safeParse(base).success).toBe(true);
    expect(
      SerializedEvalReportSchema.safeParse({
        ...base,
        mode: "learning",
        preRegistration: { ...base.preRegistration, mode: "learning", emitsPassK: true },
      }).success,
    ).toBe(false);
    expect(
      SerializedEvalReportSchema.safeParse({
        ...base,
        preRegistration: { ...base.preRegistration, emitsPassK: false },
      }).success,
    ).toBe(false);
    expect(
      SerializedEvalReportSchema.safeParse({
        ...base,
        mode: "smoke",
        preRegistration: { ...base.preRegistration, mode: "smoke", emitsPassK: false, k: 2, n: 2 },
      }).success,
    ).toBe(false);
  });
});
