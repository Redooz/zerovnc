export interface ModelCallEvent {
  readonly role: "perception" | "decision" | "planner";
  readonly observationId: string | null;
  readonly questionId: string | null;
  readonly configuredModel: string;
  readonly servedBy: string | null;
  readonly promptVersion: string | null;
  readonly fallbackReason: string | null;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly localCache?: "hit" | "miss" | null;
  readonly costUsd: number | null;
  readonly latencyMs: number | null;
  readonly outcome: "ok" | "failed";
  readonly failure: string | null;
}

export type ModelCallObserver = (event: ModelCallEvent) => void;
