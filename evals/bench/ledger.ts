import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const PHASE3_CAP_USD = 5;
export const PRIOR_SPEND_USD = 0.05;

export interface LedgerState {
  readonly capUsd: number;
  readonly spentUsd: number;
  readonly runs: readonly { readonly at: string; readonly split: string; readonly costUsd: number }[];
}

export class BudgetExceededError extends Error {
  constructor(readonly remainingUsd: number, readonly neededUsd: number) {
    super(`budget exceeded: US$${neededUsd.toFixed(4)} needed, US$${remainingUsd.toFixed(4)} remaining`);
    this.name = "BudgetExceededError";
  }
}

export function emptyLedger(): LedgerState {
  return { capUsd: PHASE3_CAP_USD, spentUsd: PRIOR_SPEND_USD, runs: [] };
}

export function remainingUsd(state: LedgerState): number {
  return state.capUsd - state.spentUsd;
}

export function assertCanSpend(state: LedgerState, estimateUsd: number): void {
  if (estimateUsd > remainingUsd(state)) throw new BudgetExceededError(remainingUsd(state), estimateUsd);
}

export function addSpend(state: LedgerState, costUsd: number, split: string, at: string): LedgerState {
  return {
    ...state,
    spentUsd: state.spentUsd + costUsd,
    runs: [...state.runs, { at, split, costUsd }],
  };
}

export function loadLedger(path: string): LedgerState {
  if (!existsSync(path)) return emptyLedger();
  return JSON.parse(readFileSync(path, "utf8")) as LedgerState;
}

export function saveLedger(path: string, state: LedgerState): void {
  writeFileSync(path, JSON.stringify(state, null, 2));
}

export function assertHeldOutAllowed(markerPath: string): void {
  if (existsSync(markerPath)) {
    throw new Error(`held-out split was already confirmed (${markerPath}); do not tune on it again`);
  }
}
