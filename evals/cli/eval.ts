import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { HttpAgentClient } from "../adapters/http-agent-client.ts";
import { HttpDesktopControl } from "../adapters/http-desktop-control.ts";
import { createTelemetrySinkFromEnv } from "../adapters/langfuse-adapter.ts";
import { writeTraceBundle } from "../adapters/local-diagnosis-store.ts";
import { SqliteTraceSource } from "../adapters/sqlite-trace-source.ts";
import { buildTraceBundle, collectTraceBundle } from "../diagnosis/trace-bundle.ts";
import { loadPracticeFixtures, type DesktopAccess } from "../fixtures/schema.ts";
import type { DesktopControl } from "../ports.ts";
import { redactText, redactValue } from "../redaction.ts";
import { describeError } from "../runner/poll-errors.ts";
import type { ReliabilityProfile } from "../runner/reliability.ts";
import { formatEvalReportJson } from "../runner/report.ts";
import type { EvalReport } from "../runner/report-types.ts";
import { runEvaluation, type EvalMode, type TrialOrder } from "../runner/runner.ts";
import {
  optionalEnv,
  parseFlags,
  parsePositiveIntFlag,
  parseProbabilityFlag,
  readJsonFile,
  requireEnv,
  runCliEntrypoint,
} from "./args.ts";

const EVAL_VALUE_FLAGS = [
  "mode",
  "k",
  "n",
  "target",
  "n-justification",
  "order",
  "fixtures",
  "out",
  "db",
  "traces-dir",
  "config-versions",
] as const;

const NonBlankString = z.string().refine((value) => value.trim().length > 0, "must be non-empty");
const ConfigVersionsSchema = z.record(NonBlankString, NonBlankString);

export interface EvalCliOptions {
  readonly mode: EvalMode;
  readonly profile: Partial<ReliabilityProfile>;
  readonly trialOrder: TrialOrder;
  readonly fixturesDir: string;
  readonly reportDir: string;
  readonly outFile?: string;
  readonly dbPath: string;
  readonly dbPathExplicit: boolean;
  readonly tracesDir?: string;
  readonly configVersionsFile?: string;
}

function parseEvalMode(raw: string | undefined): EvalMode {
  if (raw === undefined) return "reliability";
  if (raw === "reliability" || raw === "smoke" || raw === "learning") return raw;
  throw new Error(`Invalid --mode "${raw}"; expected reliability, smoke, or learning`);
}

function parseTrialOrder(raw: string | undefined): TrialOrder {
  if (raw === undefined) return "sequential";
  if (raw === "sequential" || raw === "interleaved") return raw;
  throw new Error(`Invalid --order "${raw}"; expected sequential or interleaved`);
}

function buildProfile(values: ReadonlyMap<string, string>): Partial<ReliabilityProfile> {
  const k = parsePositiveIntFlag(values.get("k"), "k");
  const n = parsePositiveIntFlag(values.get("n"), "n");
  const targetPassK = parseProbabilityFlag(values.get("target"), "target");
  const nJustification = values.get("n-justification");
  return {
    ...(k === undefined ? {} : { k }),
    ...(n === undefined ? {} : { n }),
    ...(targetPassK === undefined ? {} : { targetPassK }),
    ...(nJustification === undefined ? {} : { nJustification }),
  };
}

export function parseEvalCliOptions(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): EvalCliOptions {
  const parsed = parseFlags(argv, { allowedValueFlags: EVAL_VALUE_FLAGS });
  if (parsed.positionals.length > 0) {
    throw new Error(`Unexpected positional argument: ${parsed.positionals[0]}`);
  }
  const mode = parseEvalMode(parsed.values.get("mode"));
  const trialOrder = parseTrialOrder(parsed.values.get("order"));
  const fixturesDir = resolve(
    parsed.values.get("fixtures") ?? optionalEnv(env, "EVAL_FIXTURES_DIR", "./evals/fixtures/examples"),
  );
  const reportDir = resolve(optionalEnv(env, "EVAL_REPORT_DIR", "./reports"));
  const outRaw = parsed.values.get("out");
  const dbPathExplicit = parsed.values.has("db");
  const dbPath = resolve(parsed.values.get("db") ?? optionalEnv(env, "DATABASE_PATH", "./data/agent.sqlite"));
  const tracesRaw = parsed.values.get("traces-dir");
  const configVersionsRaw = parsed.values.get("config-versions");
  return {
    mode,
    profile: buildProfile(parsed.values),
    trialOrder,
    fixturesDir,
    reportDir,
    ...(outRaw === undefined ? {} : { outFile: resolve(outRaw) }),
    dbPath,
    dbPathExplicit,
    ...(tracesRaw === undefined ? {} : { tracesDir: resolve(tracesRaw) }),
    ...(configVersionsRaw === undefined ? {} : { configVersionsFile: resolve(configVersionsRaw) }),
  };
}

export async function loadConfigVersions(
  filePath: string,
  secrets: readonly string[] = [],
): Promise<Record<string, string>> {
  const raw = await readJsonFile(filePath, secrets);
  const result = ConfigVersionsSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; ");
    throw new Error(redactText(`Invalid config versions "${filePath}": ${details}`, secrets));
  }
  return result.data;
}

export function buildDesktopControl(env: Readonly<Record<string, string | undefined>>): DesktopControl | null {
  const checkUrl = env.EVAL_DESKTOP_CHECK_URL?.trim();
  const checkToken = env.EVAL_DESKTOP_CHECK_TOKEN?.trim();
  if (checkUrl && checkToken) return new HttpDesktopControl(checkUrl, checkToken);
  if (checkUrl || checkToken) {
    throw new Error("Both EVAL_DESKTOP_CHECK_URL and EVAL_DESKTOP_CHECK_TOKEN must be set together");
  }
  return null;
}

async function persistTraceBundles(
  report: EvalReport,
  tracesDir: string,
  traceSource: SqliteTraceSource | undefined,
  secrets: readonly string[],
): Promise<void> {
  const configVersions = report.preRegistration.configVersions;
  const configField = configVersions === undefined ? {} : { configVersions };
  for (const trial of report.trials) {
    try {
      const bundle =
        traceSource === undefined
          ? buildTraceBundle({
              evalRunId: report.evalRunId,
              report: trial,
              mode: report.mode,
              traces: [],
              ...configField,
              secrets,
            })
          : await collectTraceBundle({
              traceSource,
              report: trial,
              evalRunId: report.evalRunId,
              mode: report.mode,
              rawTaskId: trial.taskId,
              ...configField,
              secrets,
            });
      await writeTraceBundle(tracesDir, bundle);
    } catch (error) {
      console.warn(
        redactText(
          `warning: failed to persist trace bundle for ${trial.fixtureId}#${trial.trialIndex}: ${describeError(error)}`,
          secrets,
        ),
      );
    }
  }
}

async function emitEvalOutput(
  report: EvalReport,
  options: EvalCliOptions,
  secrets: readonly string[],
): Promise<string> {
  const stamp = report.generatedAt.replace(/[:.]/g, "-");
  const outFile = options.outFile ?? join(options.reportDir, `eval-${stamp}.json`);
  await mkdir(dirname(outFile), { recursive: true });
  const redactedReport = redactValue(report, secrets);
  await writeFile(outFile, `${formatEvalReportJson(redactedReport)}\n`, "utf8");
  for (const warning of report.warnings) {
    console.warn(`warning: ${redactText(warning, secrets)}`);
  }
  for (const trial of report.trials) {
    console.log(
      redactText(
        `${trial.fixtureId}#${trial.trialIndex} ${trial.verdict.toUpperCase()} expected=${trial.expectedStatus} actual=${trial.actualStatus}`,
        secrets,
      ),
    );
  }
  console.log(redactText(`report: ${outFile}`, secrets));
  return outFile;
}

export async function runEvalCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  secrets: readonly string[],
): Promise<number> {
  const options = parseEvalCliOptions(argv, env);
  if (options.dbPathExplicit && !existsSync(options.dbPath)) {
    throw new Error(redactText(`Trace database not found: ${options.dbPath}`, secrets));
  }
  const configVersions =
    options.configVersionsFile === undefined
      ? undefined
      : await loadConfigVersions(options.configVersionsFile, secrets);
  const agentUrl = requireEnv(env, "EVAL_AGENT_URL");
  const agentToken = requireEnv(env, "EVAL_AGENT_TOKEN");
  const access: DesktopAccess = {
    url: requireEnv(env, "EVAL_DESKTOP_URL"),
    password: requireEnv(env, "EVAL_DESKTOP_PASSWORD"),
  };
  const desktop = buildDesktopControl(env);
  const fixtures = await loadPracticeFixtures(options.fixturesDir);
  const traceSource = existsSync(options.dbPath) ? new SqliteTraceSource(options.dbPath) : undefined;

  try {
    const telemetrySink = createTelemetrySinkFromEnv(env, { secrets });
    const report = await runEvaluation({
      fixtures,
      agent: new HttpAgentClient(agentUrl, agentToken),
      desktop,
      access,
      secrets,
      mode: options.mode,
      profile: options.profile,
      trialOrder: options.trialOrder,
      env,
      telemetrySink,
      ...(configVersions === undefined ? {} : { configVersions }),
      ...(traceSource === undefined ? {} : { traceSource }),
    });
    await emitEvalOutput(report, options, secrets);
    if (options.tracesDir !== undefined) {
      await persistTraceBundles(report, options.tracesDir, traceSource, secrets);
    }
    return report.counts.pass === report.trials.length ? 0 : 1;
  } finally {
    traceSource?.close();
  }
}

if (import.meta.main) {
  await runCliEntrypoint((secrets) => runEvalCli(process.argv.slice(2), process.env, secrets));
}
