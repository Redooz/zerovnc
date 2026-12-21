export type ModelFailureKind = "cancelled" | "timeout" | "provider" | "malformed";

export class ModelCallError extends Error {
  constructor(
    readonly kind: ModelFailureKind,
    message: string,
    readonly retryable: boolean = false,
  ) {
    super(message);
    this.name = "ModelCallError";
  }
}

export function isFallbackEligible(error: unknown): error is ModelCallError {
  return error instanceof ModelCallError && (error.kind === "timeout" || error.kind === "provider" || error.kind === "malformed");
}
