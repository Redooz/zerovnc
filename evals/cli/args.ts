import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { redactText, redactValue } from "../redaction.ts";
import { describeError } from "../runner/poll-errors.ts";

export interface ParsedFlags {
  readonly positionals: readonly string[];
  readonly values: ReadonlyMap<string, string>;
  readonly booleans: ReadonlySet<string>;
}

export interface ParseFlagsOptions {
  readonly allowedValueFlags?: readonly string[];
  readonly allowedBooleanFlags?: readonly string[];
}

export const SECRET_ENV_KEYS = [
  "AGENT_BEARER_TOKEN",
  "EVAL_DESKTOP_PASSWORD",
  "EVAL_AGENT_TOKEN",
  "EVAL_DESKTOP_CHECK_TOKEN",
  "OPENROUTER_API_KEY",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
] as const;

export function collectEvalSecrets(env: Readonly<Record<string, string | undefined>>): string[] {
  const unique = new Set<string>();
  for (const key of SECRET_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value !== undefined && value.length > 0) unique.add(value);
  }
  const pk = env.LANGFUSE_PUBLIC_KEY?.trim();
  const sk = env.LANGFUSE_SECRET_KEY?.trim();
  if (pk && sk) {
    try {
      unique.add(btoa(`${pk}:${sk}`));
    } catch {
      // Non-Latin1 characters cannot be base64-encoded via btoa; raw keys remain redacted.
    }
  }
  return [...unique];
}

export function optionalEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: string,
): string {
  const value = env[name]?.trim();
  return value !== undefined && value.length > 0 ? value : fallback;
}

export function requireEnv(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name]?.trim();
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

interface FlagAllowList {
  readonly strict: boolean;
  readonly valueFlags: ReadonlySet<string>;
  readonly booleanFlags: ReadonlySet<string>;
}

function buildAllowList(options: ParseFlagsOptions | undefined): FlagAllowList {
  return {
    strict: options !== undefined,
    valueFlags: new Set(options?.allowedValueFlags ?? []),
    booleanFlags: new Set(options?.allowedBooleanFlags ?? []),
  };
}

function splitFlagToken(token: string): { readonly name: string; readonly inlineValue?: string } {
  const body = token.slice(2);
  const eqIndex = body.indexOf("=");
  const name = eqIndex === -1 ? body : body.slice(0, eqIndex);
  if (name.length === 0) throw new Error(`Invalid flag token: ${token}`);
  if (eqIndex === -1) return { name };
  return { name, inlineValue: body.slice(eqIndex + 1) };
}

function consumeFlag(
  argv: readonly string[],
  index: number,
  allow: FlagAllowList,
  values: Map<string, string>,
  booleans: Set<string>,
): number {
  const token = argv[index] ?? "";
  const { name, inlineValue } = splitFlagToken(token);
  const isValue = allow.valueFlags.has(name);
  const isBool = allow.booleanFlags.has(name);
  if (allow.strict && !isValue && !isBool) throw new Error(`Unknown flag: --${name}`);

  if (inlineValue !== undefined) {
    if (isBool) throw new Error(`Flag --${name} does not accept a value`);
    if (inlineValue.length === 0) throw new Error(`Flag --${name} requires a value`);
    values.set(name, inlineValue);
    return index + 1;
  }

  if (isBool) {
    booleans.add(name);
    return index + 1;
  }

  const next = argv[index + 1];
  const hasValue = next !== undefined && !next.startsWith("--");
  if (hasValue) {
    if (next.length === 0) throw new Error(`Flag --${name} requires a value`);
    values.set(name, next);
    return index + 2;
  }
  if (isValue) throw new Error(`Flag --${name} requires a value`);
  booleans.add(name);
  return index + 1;
}

export function parseFlags(argv: readonly string[], options?: ParseFlagsOptions): ParsedFlags {
  const allow = buildAllowList(options);
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  let index = 0;

  while (index < argv.length) {
    const token = argv[index] ?? "";
    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith("--")) {
      index = consumeFlag(argv, index, allow, values, booleans);
      continue;
    }
    positionals.push(token);
    index += 1;
  }
  return { positionals, values, booleans };
}

export function parsePositiveIntFlag(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new Error(`Flag --${name} must be a positive integer`);
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Flag --${name} must be a positive integer`);
  }
  return parsed;
}

export function parseProbabilityFlag(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
    throw new Error(`Flag --${name} must be a number in (0, 1]`);
  }
  return parsed;
}

export async function readJsonFile(filePath: string, secrets: readonly string[] = []): Promise<unknown> {
  const text = await readFile(filePath, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(redactText(`Invalid JSON in "${filePath}"`, secrets));
  }
}

function writeToStdout(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export async function writeJsonOutput(
  filePath: string | undefined,
  data: unknown,
  secrets: readonly string[] = [],
): Promise<void> {
  const safe = secrets.length > 0 ? redactValue(data, secrets) : data;
  const json = `${JSON.stringify(safe, null, 2)}\n`;
  if (filePath === undefined) {
    await writeToStdout(json);
    return;
  }
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, json, "utf8");
}

export async function runCliEntrypoint(
  run: (secrets: readonly string[]) => Promise<number>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
  const secrets = collectEvalSecrets(env);
  try {
    const code = await run(secrets);
    process.exit(code);
  } catch (error) {
    const message = redactText(describeError(error), secrets);
    console.error(message);
    process.exit(1);
  }
}
