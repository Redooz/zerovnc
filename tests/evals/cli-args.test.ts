import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  collectEvalSecrets,
  parseFlags,
  parsePositiveIntFlag,
  parseProbabilityFlag,
  requireEnv,
} from "../../evals/cli/args.ts";
import { parseCalibrateCliOptions } from "../../evals/cli/calibrate.ts";
import { parseDiagnosisCommand } from "../../evals/cli/diagnosis.ts";
import { parseEvalCliOptions } from "../../evals/cli/eval.ts";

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

  test("collectEvalSecrets includes all configured secret keys, trimmed and deduplicated", () => {
    const secrets = collectEvalSecrets({
      EVAL_DESKTOP_PASSWORD: "  pw-secret  ",
      EVAL_AGENT_TOKEN: "agent-secret",
      EVAL_DESKTOP_CHECK_TOKEN: "check-secret",
      OPENROUTER_API_KEY: "or-secret",
      LANGFUSE_PUBLIC_KEY: "pk-secret",
      LANGFUSE_SECRET_KEY: "sk-secret",
      UNRELATED_KEY: "ignored",
    });

    expect(secrets).toEqual([
      "pw-secret",
      "agent-secret",
      "check-secret",
      "or-secret",
      "pk-secret",
      "sk-secret",
    ]);

    const deduped = collectEvalSecrets({
      EVAL_AGENT_TOKEN: "same",
      EVAL_DESKTOP_CHECK_TOKEN: "same",
      OPENROUTER_API_KEY: "   ",
      LANGFUSE_PUBLIC_KEY: "",
    });
    expect(deduped).toEqual(["same"]);
  });

  test("requireEnv rejects missing or whitespace-only values", () => {
    expect(requireEnv({ FOO: " bar " }, "FOO")).toBe("bar");
    expect(() => requireEnv({ FOO: "   " }, "FOO")).toThrow("Missing required environment variable FOO");
    expect(() => requireEnv({}, "BAR")).toThrow("Missing required environment variable BAR");
  });
});

describe("parseEvalCliOptions", () => {
  test("uses defaults and env fallbacks", () => {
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
      tracesDir: resolve("./traces"),
    });
  });

  test("rejects invalid mode, order, unknown flags, and positionals", () => {
    expect(() => parseEvalCliOptions(["--mode", "invalid"], {})).toThrow('Invalid --mode "invalid"');
    expect(() => parseEvalCliOptions(["--order", "random"], {})).toThrow('Invalid --order "random"');
    expect(() => parseEvalCliOptions(["--bogus", "1"], {})).toThrow("Unknown flag: --bogus");
    expect(() => parseEvalCliOptions(["extra"], {})).toThrow("Unexpected positional argument: extra");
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
