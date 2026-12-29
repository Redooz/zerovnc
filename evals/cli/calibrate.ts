import { resolve } from "node:path";
import { runCalibration } from "../calibration/engine.ts";
import { parseFlags, readJsonFile, runCliEntrypoint, writeJsonOutput } from "./args.ts";

const CALIBRATE_VALUE_FLAGS = [
  "config",
  "dataset",
  "marker",
  "frozen",
  "expected-hash",
  "out",
] as const;

const USAGE =
  "Usage: bun run eval:calibrate --config <file> --dataset <file> --marker <file> [--frozen <file>] [--expected-hash <hash>] [--out <file>]";

export interface CalibrateCliOptions {
  readonly configFile: string;
  readonly datasetFile: string;
  readonly markerPath: string;
  readonly frozenConfigPath?: string;
  readonly expectedConfigHash?: string;
  readonly outFile?: string;
}

function requireFlag(values: ReadonlyMap<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined) throw new Error(`Missing required flag --${name}\n${USAGE}`);
  return value;
}

export function parseCalibrateCliOptions(argv: readonly string[]): CalibrateCliOptions {
  const parsed = parseFlags(argv, { allowedValueFlags: CALIBRATE_VALUE_FLAGS });
  if (parsed.positionals.length > 0) {
    throw new Error(`Unexpected positional argument: ${parsed.positionals[0]}\n${USAGE}`);
  }
  const frozen = parsed.values.get("frozen");
  const expectedConfigHash = parsed.values.get("expected-hash");
  const out = parsed.values.get("out");
  return {
    configFile: resolve(requireFlag(parsed.values, "config")),
    datasetFile: resolve(requireFlag(parsed.values, "dataset")),
    markerPath: resolve(requireFlag(parsed.values, "marker")),
    ...(frozen === undefined ? {} : { frozenConfigPath: resolve(frozen) }),
    ...(expectedConfigHash === undefined ? {} : { expectedConfigHash }),
    ...(out === undefined ? {} : { outFile: resolve(out) }),
  };
}

async function runCalibrateCli(
  argv: readonly string[],
  secrets: readonly string[],
): Promise<number> {
  const options = parseCalibrateCliOptions(argv);
  const [config, dataset] = await Promise.all([
    readJsonFile(options.configFile, secrets),
    readJsonFile(options.datasetFile, secrets),
  ]);
  const report = runCalibration({
    config,
    dataset,
    markerPath: options.markerPath,
    ...(options.frozenConfigPath === undefined ? {} : { frozenConfigPath: options.frozenConfigPath }),
    ...(options.expectedConfigHash === undefined ? {} : { expectedConfigHash: options.expectedConfigHash }),
  });
  await writeJsonOutput(options.outFile, report, secrets);
  return report.status === "passed" ? 0 : 1;
}

if (import.meta.main) {
  await runCliEntrypoint((secrets) => runCalibrateCli(process.argv.slice(2), secrets));
}
