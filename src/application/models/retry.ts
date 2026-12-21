import { ModelCallError } from "../ports/model-call-error.ts";
import type { ModelRoute } from "./route.ts";

export interface RetryPolicy {
  readonly attempts: number;
  readonly backoffMs: number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly onRetry?: (info: { readonly model: string; readonly attempt: number; readonly reason: string }) => void;
}

export const DEFAULT_RETRY: RetryPolicy = { attempts: 2, backoffMs: 400 };

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export function withRetry<Req extends { readonly signal: AbortSignal }, Res>(
  route: ModelRoute<Req, Res>,
  policy: RetryPolicy = DEFAULT_RETRY,
): ModelRoute<Req, Res> {
  const sleep = policy.sleep ?? abortableSleep;
  return {
    model: route.model,
    async call(request: Req): Promise<Res> {
      let attempt = 1;
      for (;;) {
        try {
          return await route.call(request);
        } catch (error) {
          const retry =
            error instanceof ModelCallError && error.retryable && attempt < policy.attempts && !request.signal.aborted;
          if (!retry) throw error;
          policy.onRetry?.({ model: route.model, attempt, reason: (error as ModelCallError).message });
          await sleep(policy.backoffMs * attempt, request.signal);
          if (request.signal.aborted) throw new ModelCallError("cancelled", "request cancelled during retry backoff");
          attempt += 1;
        }
      }
    },
  };
}
