import type { Screenshot } from "../../domain/desktop/screenshot.ts";
import type { ModelCallEvent } from "../ports/model-call-observer.ts";
import type { PerceptionOutput } from "../ports/perception-model.ts";
import { PerceptionFrameCache } from "./frame-cache.ts";

export interface CachedPerception {
  readonly output: PerceptionOutput;
  readonly fallbackReason: string | null;
}

export interface PerceptionCacheConfig {
  readonly store: PerceptionFrameCache;
  readonly version: string;
}

export interface PerceptionCacheLookup {
  readonly key: string | null;
  readonly cacheState: "hit" | "miss" | "off";
  readonly cached: CachedPerception | null;
}

export function lookupCachedPerception(
  cache: PerceptionCacheConfig | undefined,
  screenshot: Screenshot,
  models: readonly string[],
): PerceptionCacheLookup {
  if (cache === undefined) {
    return { key: null, cacheState: "off", cached: null };
  }
  const key = PerceptionFrameCache.keyFor(screenshot, models, cache.version);
  const cached = cache.store.get(key);
  return { key, cacheState: cached !== null ? "hit" : "miss", cached };
}

export function rebindCachedOutput(cached: CachedPerception): {
  readonly result: PerceptionOutput;
  readonly fallbackReason: string | null;
} {
  return {
    result: {
      draft: cached.output.draft,
      metadata: {
        ...cached.output.metadata,
        promptTokens: 0,
        completionTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        latencyMs: 0,
      },
    },
    fallbackReason: cached.fallbackReason,
  };
}

export function buildPerceptionFailedEvent(
  observationId: string,
  configuredModel: string,
  cacheState: "hit" | "miss" | "off",
  failure: string,
): ModelCallEvent {
  return {
    role: "perception",
    observationId,
    questionId: null,
    configuredModel,
    servedBy: null,
    promptVersion: null,
    fallbackReason: null,
    promptTokens: null,
    completionTokens: null,
    localCache: cacheState === "miss" ? "miss" : null,
    costUsd: null,
    latencyMs: null,
    outcome: "failed",
    failure,
  };
}

export function buildPerceptionOkEvent(
  observationId: string,
  configuredModel: string,
  result: PerceptionOutput,
  fallbackReason: string | null,
  cacheState: "hit" | "miss" | "off",
): ModelCallEvent {
  return {
    role: "perception",
    observationId,
    questionId: null,
    configuredModel,
    servedBy: result.metadata.servedBy,
    promptVersion: result.metadata.promptVersion,
    fallbackReason,
    promptTokens: result.metadata.promptTokens,
    completionTokens: result.metadata.completionTokens,
    cacheReadTokens: result.metadata.cacheReadTokens ?? null,
    cacheWriteTokens: result.metadata.cacheWriteTokens ?? null,
    localCache: cacheState === "off" ? null : cacheState,
    costUsd: result.metadata.costUsd,
    latencyMs: result.metadata.latencyMs,
    outcome: "ok",
    failure: null,
  };
}
