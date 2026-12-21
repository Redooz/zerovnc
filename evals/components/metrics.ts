export type EvalSplit = "development" | "held_out";

export type CaseKind = "target" | "field" | "record" | "transition";

export type Expectation =
  | { readonly kind: "grounded"; readonly elementId: string }
  | { readonly kind: "abstain"; readonly reason: string }
  | { readonly kind: "error"; readonly reason: string };

export function isErrorReason(reason: string): boolean {
  return reason === "perception_failed" || reason === "model_failed" || reason === "invalid_answer" || reason === "unexpected" || reason.startsWith("model_");
}

export interface CaseResult {
  readonly caseId: string;
  readonly split: EvalSplit;
  readonly kind: CaseKind;
  readonly expected: Expectation;
  readonly actual: Expectation;
  readonly servedFallback: boolean;
  readonly latencyMs: number;
  readonly tokens: number;
  readonly costUsd: number;
}

export interface SplitMetrics {
  readonly cases: number;
  readonly targetRecall: number | null;
  readonly groundingPrecision: number | null;
  readonly abstentionCorrectness: number | null;
  readonly decisionAccuracy: number;
  readonly errorRate: number;
  readonly wrongGroundingRate: number;
  readonly fallbackRate: number;
  readonly latencyP50Ms: number;
  readonly latencyP95Ms: number;
  readonly latencyMaxMs: number;
  readonly tokens: number;
  readonly costUsd: number;
}

export interface EvalMetrics {
  readonly development: SplitMetrics;
  readonly heldOut: SplitMetrics;
}

export class SplitLeakError extends Error {
  constructor(readonly caseIds: readonly string[]) {
    super(`case ids appear in both development and held-out sets: ${caseIds.join(", ")}`);
    this.name = "SplitLeakError";
  }
}

export function assertNoSplitLeak(results: readonly CaseResult[]): void {
  const dev = new Set(results.filter((r) => r.split === "development").map((r) => r.caseId));
  const leaked = [...new Set(results.filter((r) => r.split === "held_out" && dev.has(r.caseId)).map((r) => r.caseId))];
  if (leaked.length > 0) throw new SplitLeakError(leaked);
}

function isCorrect(result: CaseResult): boolean {
  const { expected, actual } = result;
  if (expected.kind === "grounded") return actual.kind === "grounded" && actual.elementId === expected.elementId;
  if (actual.kind === "error") return false;
  return actual.kind === "abstain" && (expected.reason === "any" || actual.reason === expected.reason);
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? 0;
}

export function computeSplitMetrics(results: readonly CaseResult[]): SplitMetrics {
  const grounded = results.filter((r) => r.expected.kind === "grounded");
  const abstain = results.filter((r) => r.expected.kind === "abstain");
  const answered = results.filter((r) => r.actual.kind === "grounded");
  const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  return {
    cases: results.length,
    targetRecall: ratio(grounded.filter(isCorrect).length, grounded.length),
    groundingPrecision: ratio(answered.filter((r) => r.expected.kind === "grounded" && isCorrect(r)).length, answered.length),
    abstentionCorrectness: ratio(abstain.filter(isCorrect).length, abstain.length),
    decisionAccuracy: ratio(results.filter(isCorrect).length, results.length) ?? 0,
    errorRate: ratio(results.filter((r) => r.actual.kind === "error").length, results.length) ?? 0,
    wrongGroundingRate: ratio(answered.filter((r) => !isCorrect(r)).length, results.length) ?? 0,
    fallbackRate: ratio(results.filter((r) => r.servedFallback).length, results.length) ?? 0,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    latencyMaxMs: latencies.at(-1) ?? 0,
    tokens: results.reduce((total, r) => total + r.tokens, 0),
    costUsd: results.reduce((total, r) => total + r.costUsd, 0),
  };
}

export function computeMetrics(results: readonly CaseResult[]): EvalMetrics {
  assertNoSplitLeak(results);
  return {
    development: computeSplitMetrics(results.filter((r) => r.split === "development")),
    heldOut: computeSplitMetrics(results.filter((r) => r.split === "held_out")),
  };
}

export interface ConfigSummary {
  readonly name: string;
  readonly metrics: SplitMetrics;
}

export interface WinnerCriteria {
  readonly tolerance: number;
  readonly minAccuracy: number;
  readonly maxErrorRate: number;
  readonly maxWrongGroundingRate: number;
}

export const DEFAULT_WINNER_CRITERIA: WinnerCriteria = {
  tolerance: 0.05,
  minAccuracy: 0.8,
  maxErrorRate: 0.1,
  maxWrongGroundingRate: 0.1,
};

export function selectWinner(configs: readonly ConfigSummary[], criteria: Partial<WinnerCriteria> = {}): ConfigSummary | null {
  const c = { ...DEFAULT_WINNER_CRITERIA, ...criteria };
  const eligible = configs.filter(
    (cfg) =>
      cfg.metrics.cases > 0 &&
      cfg.metrics.decisionAccuracy >= c.minAccuracy &&
      cfg.metrics.errorRate <= c.maxErrorRate &&
      cfg.metrics.wrongGroundingRate <= c.maxWrongGroundingRate,
  );
  if (eligible.length === 0) return null;
  const bestAccuracy = Math.max(...eligible.map((cfg) => cfg.metrics.decisionAccuracy));
  const bestAbstention = Math.max(...eligible.map((cfg) => cfg.metrics.abstentionCorrectness ?? 1));
  const qualifying = eligible.filter(
    (cfg) =>
      cfg.metrics.decisionAccuracy >= bestAccuracy - c.tolerance &&
      (cfg.metrics.abstentionCorrectness ?? 1) >= bestAbstention - c.tolerance,
  );
  return qualifying.reduce((fastest, cfg) => (cfg.metrics.latencyP50Ms < fastest.metrics.latencyP50Ms ? cfg : fastest));
}
