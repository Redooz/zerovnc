import type { ElementRelation, ObservedElement } from "../../domain/perception/observation.ts";
import type { Screenshot } from "../../domain/desktop/screenshot.ts";

export interface PerceptionRequest {
  readonly observationId: string;
  readonly screenshot: Screenshot;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface PerceptionDraft {
  readonly elements: readonly ObservedElement[];
  readonly relations: readonly ElementRelation[];
  readonly rejectedElements: number;
  readonly rejections?: readonly string[];
}

export interface ModelCallMetadata {
  readonly model: string;
  readonly servedBy: string;
  readonly promptVersion: string;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly costUsd: number | null;
  readonly latencyMs: number;
}

export interface PerceptionOutput {
  readonly draft: PerceptionDraft;
  readonly metadata: ModelCallMetadata;
}
