import { isFallbackEligible } from "../ports/model-call-error.ts";

export interface ModelRoute<Req, Res> {
  readonly model: string;
  call(request: Req): Promise<Res>;
}

export interface RouteOutcome<Res> {
  readonly result: Res;
  readonly servedBy: string;
  readonly fallbackReason: string | null;
}

export async function callWithFallback<Req, Res>(
  primary: ModelRoute<Req, Res>,
  fallback: ModelRoute<Req, Res>,
  request: Req,
  signal: AbortSignal,
): Promise<RouteOutcome<Res>> {
  try {
    const result = await primary.call(request);
    return { result, servedBy: primary.model, fallbackReason: null };
  } catch (error) {
    if (!isFallbackEligible(error) || signal.aborted) throw error;
    const reason = `${primary.model}: ${error.kind}`;
    const result = await fallback.call(request);
    return { result, servedBy: fallback.model, fallbackReason: reason };
  }
}
