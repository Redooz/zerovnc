import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

export const DEFAULT_SPEND_CAP_USD = 5;

const SpendEntrySchema = z.object({
  at: z.string(),
  runId: z.string(),
  category: z.string(),
  costUsd: z.number().finite().nonnegative(),
});

const LedgerStateSchema = z.object({
  capUsd: z.number().finite().positive(),
  spentUsd: z.number().finite().nonnegative(),
  runs: z.array(SpendEntrySchema),
});

export type SpendEntry = z.infer<typeof SpendEntrySchema>;

export interface LedgerState {
  readonly capUsd: number;
  readonly spentUsd: number;
  readonly runs: readonly SpendEntry[];
}

export class BudgetExceededError extends Error {
  constructor(
    readonly remainingUsd: number,
    readonly neededUsd: number,
  ) {
    super(`budget exceeded: US$${neededUsd.toFixed(4)} needed, US$${remainingUsd.toFixed(4)} remaining`);
    this.name = "BudgetExceededError";
  }
}

function assertPositiveCap(capUsd: number): void {
  if (!Number.isFinite(capUsd) || capUsd <= 0) {
    throw new Error(`Invalid spend cap: ${String(capUsd)} (must be a positive finite number)`);
  }
}

function assertNonNegativeAmount(value: number, field: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${field}: ${String(value)} (must be a non-negative finite number)`);
  }
}

export function resolveSpendCapUsd(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.EVAL_SPEND_CAP_USD;
  if (raw === undefined || raw === "") return DEFAULT_SPEND_CAP_USD;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid EVAL_SPEND_CAP_USD: ${JSON.stringify(raw)} (must be a positive finite number)`);
  }
  return parsed;
}

export function emptyLedger(capUsd: number = DEFAULT_SPEND_CAP_USD): LedgerState {
  assertPositiveCap(capUsd);
  return { capUsd, spentUsd: 0, runs: [] };
}

export function remainingUsd(state: LedgerState): number {
  return state.capUsd - state.spentUsd;
}

export function assertCanSpend(state: LedgerState, estimateUsd: number): void {
  assertNonNegativeAmount(estimateUsd, "estimateUsd");
  const remaining = remainingUsd(state);
  if (estimateUsd > remaining) {
    throw new BudgetExceededError(remaining, estimateUsd);
  }
}

export function addSpend(state: LedgerState, entry: SpendEntry): LedgerState {
  assertNonNegativeAmount(entry.costUsd, "costUsd");
  return {
    ...state,
    spentUsd: state.spentUsd + entry.costUsd,
    runs: [...state.runs, { ...entry }],
  };
}

export function loadLedger(path: string, capUsd: number = DEFAULT_SPEND_CAP_USD): LedgerState {
  if (!existsSync(path)) return emptyLedger(capUsd);
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  return LedgerStateSchema.parse(raw);
}

export function saveLedger(path: string, state: LedgerState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2));
}
