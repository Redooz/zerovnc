import type { Screenshot } from "../../domain/desktop/screenshot.ts";
import { createObservation, ObservationError, type Observation } from "../../domain/perception/observation.ts";
import type { TaskId } from "../../domain/tasks/task.ts";
import { callWithFallback, type ModelRoute } from "../models/route.ts";
import { ModelCallError } from "../ports/model-call-error.ts";
import type { ModelCallObserver } from "../ports/model-call-observer.ts";
import type { PerceptionOutput, PerceptionRequest } from "../ports/perception-model.ts";
import {
  buildPerceptionFailedEvent,
  buildPerceptionOkEvent,
  lookupCachedPerception,
  rebindCachedOutput,
  type PerceptionCacheConfig,
} from "./perception-telemetry.ts";

export type AbstentionReason = "model_failed" | "unreadable_output" | "no_grounded_elements";

export type PerceptionOutcome =
  | {
      readonly status: "observed";
      readonly observation: Observation;
      readonly metadata: PerceptionOutput["metadata"];
      readonly fallbackReason: string | null;
      readonly rejectedElements: number;
      readonly rejections: readonly string[];
      readonly cache: "hit" | "miss" | "off";
    }
  | {
      readonly status: "abstained";
      readonly reason: AbstentionReason;
      readonly detail: string;
      readonly fallbackReason: string | null;
    };

export interface PerceiveScreenDeps {
  readonly primary: ModelRoute<PerceptionRequest, PerceptionOutput>;
  readonly fallback: ModelRoute<PerceptionRequest, PerceptionOutput>;
  readonly timeoutMs: number;
  readonly observe?: ModelCallObserver;
  readonly cache?: PerceptionCacheConfig;
}

export interface PerceiveInput {
  readonly taskId: TaskId;
  readonly screenshot: Screenshot;
  readonly signal: AbortSignal;
}

export class PerceiveScreen {
  constructor(private readonly deps: PerceiveScreenDeps) {}

  async perceive(input: PerceiveInput): Promise<PerceptionOutcome> {
    const request: PerceptionRequest = {
      observationId: input.screenshot.observationId,
      screenshot: input.screenshot,
      signal: input.signal,
      timeoutMs: this.deps.timeoutMs,
    };
    const lookup = lookupCachedPerception(this.deps.cache, input.screenshot, [
      this.deps.primary.model,
      this.deps.fallback.model,
    ]);
    const resolved =
      lookup.cached !== null
        ? rebindCachedOutput(lookup.cached)
        : await this.callModels(request, lookup.cacheState);
    if ("status" in resolved) return resolved;

    this.deps.observe?.(
      buildPerceptionOkEvent(
        request.observationId,
        this.deps.primary.model,
        resolved.result,
        resolved.fallbackReason,
        lookup.cacheState,
      ),
    );
    return this.buildOutcome(input, resolved.result, resolved.fallbackReason, lookup.key, lookup.cacheState);
  }

  private async callModels(
    request: PerceptionRequest,
    cacheState: "hit" | "miss" | "off",
  ): Promise<{ readonly result: PerceptionOutput; readonly fallbackReason: string | null } | PerceptionOutcome> {
    try {
      const routed = await callWithFallback(this.deps.primary, this.deps.fallback, request, request.signal);
      return { result: routed.result, fallbackReason: routed.fallbackReason };
    } catch (error) {
      const detail = error instanceof ModelCallError ? error.kind : "unexpected error";
      this.deps.observe?.(buildPerceptionFailedEvent(request.observationId, this.deps.primary.model, cacheState, detail));
      return { status: "abstained", reason: "model_failed", detail, fallbackReason: null };
    }
  }

  private buildOutcome(
    input: PerceiveInput,
    result: PerceptionOutput,
    fallbackReason: string | null,
    cacheKey: string | null,
    cacheState: "hit" | "miss" | "off",
  ): PerceptionOutcome {
    try {
      const observation = createObservation({
        id: input.screenshot.observationId,
        taskId: input.taskId,
        capturedAt: input.screenshot.capturedAt,
        width: input.screenshot.width,
        height: input.screenshot.height,
        frameRevision: input.screenshot.frameRevision,
        screenshotRef: null,
        elements: result.draft.elements,
        relations: result.draft.relations,
      });
      if (observation.elements.length === 0) {
        return {
          status: "abstained",
          reason: "no_grounded_elements",
          detail: `${result.draft.rejectedElements} element(s) rejected`,
          fallbackReason,
        };
      }
      if (this.deps.cache !== undefined && cacheKey !== null && cacheState === "miss") {
        this.deps.cache.store.set(cacheKey, result, fallbackReason);
      }
      return {
        status: "observed",
        observation,
        metadata: result.metadata,
        fallbackReason,
        rejectedElements: result.draft.rejectedElements,
        rejections: result.draft.rejections ?? [],
        cache: cacheState,
      };
    } catch (error) {
      if (error instanceof ObservationError) {
        return { status: "abstained", reason: "unreadable_output", detail: error.issues.join("; "), fallbackReason };
      }
      throw error;
    }
  }
}
