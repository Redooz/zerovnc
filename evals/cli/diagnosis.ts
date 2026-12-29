import { join, resolve } from "node:path";
import type { z } from "zod";
import { createLabelSourceFromEnv } from "../adapters/langfuse-adapter.ts";
import {
  readLabelSnapshot,
  writeLabelSnapshot,
  writeTaxonomyReport,
} from "../adapters/local-diagnosis-store.ts";
import { compareSingleLever } from "../diagnosis/compare.ts";
import { buildTaxonomyReport } from "../diagnosis/taxonomy.ts";
import type { TaxonomyReport } from "../diagnosis/types.ts";
import { redactText, redactValue } from "../redaction.ts";
import { optionalEnv, parseFlags, readJsonFile, runCliEntrypoint, writeJsonOutput } from "./args.ts";
import {
  SerializedEvalReportSchema,
  SingleLeverSpecSchema,
  TaxonomyReportSchema,
} from "./diagnosis-schemas.ts";

const USAGE = [
  "Usage: bun run eval:diagnosis <subcommand> [flags]",
  "  pull [--out <file>] [--dataset <name>] [--since <iso>]",
  "  report --snapshot <file> [--out <file>]",
  "  compare --baseline <file> --after <file> --lever <json-file> [--baseline-taxonomy <file>] [--after-taxonomy <file>] [--out <file>]",
].join("\n");

export type DiagnosisCommand =
  | { readonly subcommand: "pull"; readonly outFile?: string; readonly dataset?: string; readonly since?: string }
  | { readonly subcommand: "report"; readonly snapshotFile: string; readonly outFile?: string }
  | {
      readonly subcommand: "compare";
      readonly baselineFile: string;
      readonly afterFile: string;
      readonly leverFile: string;
      readonly baselineTaxonomyFile?: string;
      readonly afterTaxonomyFile?: string;
      readonly outFile?: string;
    };

function requireFlag(values: ReadonlyMap<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined) throw new Error(`Missing required flag --${name}\n${USAGE}`);
  return value;
}

function parsePullCommand(args: readonly string[]): DiagnosisCommand {
  const parsed = parseFlags(args, { allowedValueFlags: ["out", "dataset", "since"] });
  if (parsed.positionals.length > 0) throw new Error(`Unexpected argument: ${parsed.positionals[0]}\n${USAGE}`);
  const out = parsed.values.get("out");
  const dataset = parsed.values.get("dataset");
  const since = parsed.values.get("since");
  return {
    subcommand: "pull",
    ...(out === undefined ? {} : { outFile: resolve(out) }),
    ...(dataset === undefined ? {} : { dataset }),
    ...(since === undefined ? {} : { since }),
  };
}

function parseReportCommand(args: readonly string[]): DiagnosisCommand {
  const parsed = parseFlags(args, { allowedValueFlags: ["snapshot", "out"] });
  if (parsed.positionals.length > 0) throw new Error(`Unexpected argument: ${parsed.positionals[0]}\n${USAGE}`);
  const out = parsed.values.get("out");
  return {
    subcommand: "report",
    snapshotFile: resolve(requireFlag(parsed.values, "snapshot")),
    ...(out === undefined ? {} : { outFile: resolve(out) }),
  };
}

function parseCompareCommand(args: readonly string[]): DiagnosisCommand {
  const parsed = parseFlags(args, {
    allowedValueFlags: ["baseline", "after", "lever", "baseline-taxonomy", "after-taxonomy", "out"],
  });
  if (parsed.positionals.length > 0) throw new Error(`Unexpected argument: ${parsed.positionals[0]}\n${USAGE}`);
  const baselineTax = parsed.values.get("baseline-taxonomy");
  const afterTax = parsed.values.get("after-taxonomy");
  const out = parsed.values.get("out");
  return {
    subcommand: "compare",
    baselineFile: resolve(requireFlag(parsed.values, "baseline")),
    afterFile: resolve(requireFlag(parsed.values, "after")),
    leverFile: resolve(requireFlag(parsed.values, "lever")),
    ...(baselineTax === undefined ? {} : { baselineTaxonomyFile: resolve(baselineTax) }),
    ...(afterTax === undefined ? {} : { afterTaxonomyFile: resolve(afterTax) }),
    ...(out === undefined ? {} : { outFile: resolve(out) }),
  };
}

export function parseDiagnosisCommand(argv: readonly string[]): DiagnosisCommand {
  const [subcommand, ...rest] = argv;
  if (subcommand === "pull") return parsePullCommand(rest);
  if (subcommand === "report") return parseReportCommand(rest);
  if (subcommand === "compare") return parseCompareCommand(rest);
  throw new Error(`${subcommand === undefined ? "Missing" : `Unknown`} subcommand${subcommand === undefined ? "" : ` "${subcommand}"`}\n${USAGE}`);
}

function parseWithSchema<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; ");
    throw new Error(`Invalid ${label}: ${details}`);
  }
  return result.data;
}

async function runPull(
  cmd: Extract<DiagnosisCommand, { subcommand: "pull" }>,
  env: Readonly<Record<string, string | undefined>>,
  secrets: readonly string[],
): Promise<number> {
  const source = createLabelSourceFromEnv(env, { secrets });
  if (source === null) {
    throw new Error("Langfuse environment variables (LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY) are required for pull");
  }
  const snapshot = await source.fetchLabels({
    ...(cmd.dataset === undefined ? {} : { dataset: cmd.dataset }),
    ...(cmd.since === undefined ? {} : { since: cmd.since }),
  });
  const stamp = snapshot.pulledAt.replace(/[:.]/g, "-");
  const reportDir = resolve(optionalEnv(env, "EVAL_REPORT_DIR", "./reports"));
  const outFile = cmd.outFile ?? join(reportDir, "diagnosis", `coding-${stamp}.json`);
  await writeLabelSnapshot(outFile, snapshot);
  console.log(redactText(`snapshot: ${outFile} (${snapshot.labels.length} labels)`, secrets));
  return 0;
}

async function runReport(
  cmd: Extract<DiagnosisCommand, { subcommand: "report" }>,
  secrets: readonly string[],
): Promise<number> {
  const snapshot = await readLabelSnapshot(cmd.snapshotFile);
  const report = buildTaxonomyReport(snapshot);
  if (cmd.outFile !== undefined) {
    await writeTaxonomyReport(cmd.outFile, redactValue(report, secrets));
    console.log(redactText(`taxonomy: ${cmd.outFile}`, secrets));
  } else {
    await writeJsonOutput(undefined, report, secrets);
  }
  return 0;
}

async function loadOptionalTaxonomy(
  filePath: string | undefined,
  secrets: readonly string[],
): Promise<TaxonomyReport | undefined> {
  if (filePath === undefined) return undefined;
  const raw = await readJsonFile(filePath, secrets);
  return parseWithSchema(TaxonomyReportSchema, raw, `taxonomy "${filePath}"`);
}

async function runCompare(
  cmd: Extract<DiagnosisCommand, { subcommand: "compare" }>,
  secrets: readonly string[],
): Promise<number> {
  const baseline = parseWithSchema(
    SerializedEvalReportSchema,
    await readJsonFile(cmd.baselineFile, secrets),
    `baseline report "${cmd.baselineFile}"`,
  );
  const after = parseWithSchema(
    SerializedEvalReportSchema,
    await readJsonFile(cmd.afterFile, secrets),
    `after report "${cmd.afterFile}"`,
  );
  const lever = parseWithSchema(
    SingleLeverSpecSchema,
    await readJsonFile(cmd.leverFile, secrets),
    `lever spec "${cmd.leverFile}"`,
  );
  const baselineTaxonomy = await loadOptionalTaxonomy(cmd.baselineTaxonomyFile, secrets);
  const afterTaxonomy = await loadOptionalTaxonomy(cmd.afterTaxonomyFile, secrets);
  const report = compareSingleLever({
    baseline,
    after,
    lever,
    ...(baselineTaxonomy === undefined ? {} : { baselineTaxonomy }),
    ...(afterTaxonomy === undefined ? {} : { afterTaxonomy }),
  });
  await writeJsonOutput(cmd.outFile, report, secrets);
  return 0;
}

async function runDiagnosisCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  secrets: readonly string[],
): Promise<number> {
  const command = parseDiagnosisCommand(argv);
  if (command.subcommand === "pull") return runPull(command, env, secrets);
  if (command.subcommand === "report") return runReport(command, secrets);
  return runCompare(command, secrets);
}

if (import.meta.main) {
  await runCliEntrypoint((secrets) => runDiagnosisCli(process.argv.slice(2), process.env, secrets));
}
