import { redactText } from "../redaction.ts";

export class EvalHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "EvalHttpError";
    this.status = status;
  }
}

export type EvalSchemaErrorKind = "invalid_json" | "schema_mismatch";

export class EvalSchemaError extends Error {
  readonly kind: EvalSchemaErrorKind;

  constructor(kind: EvalSchemaErrorKind, message: string) {
    super(message);
    this.name = "EvalSchemaError";
    this.kind = kind;
  }
}

export type PollErrorDisposition = "transient" | "permanent";

export type PollErrorKind =
  | "network"
  | "timeout"
  | "rate_limited"
  | "server_error"
  | "client_error"
  | "invalid_json"
  | "schema_mismatch"
  | "unknown";

export interface ClassifiedPollError {
  readonly disposition: PollErrorDisposition;
  readonly kind: PollErrorKind;
  readonly status?: number;
  readonly message: string;
}

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const TRANSIENT_FETCH_MESSAGE_RE = /^(fetch failed|failed to fetch|networkerror|load failed)/i;

function extractErrorCode(error: Error): string | undefined {
  if ("code" in error && typeof error.code === "string") return error.code;
  if ("cause" in error && error.cause instanceof Error && "code" in error.cause && typeof error.cause.code === "string") {
    return error.cause.code;
  }
  return undefined;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

function classifyHttpError(error: EvalHttpError, secrets: readonly string[]): ClassifiedPollError {
  const message = redactText(error.message, secrets);
  if (error.status === 429) {
    return { disposition: "transient", kind: "rate_limited", status: error.status, message };
  }
  if (error.status >= 500 && error.status <= 599) {
    return { disposition: "transient", kind: "server_error", status: error.status, message };
  }
  if (error.status >= 400 && error.status <= 499) {
    return { disposition: "permanent", kind: "client_error", status: error.status, message };
  }
  return { disposition: "permanent", kind: "unknown", status: error.status, message };
}

function classifyErrorInstance(error: Error, secrets: readonly string[]): ClassifiedPollError {
  const message = redactText(error.message, secrets);
  if (error.name === "TimeoutError" || error.name === "AbortError") {
    return { disposition: "transient", kind: "timeout", message };
  }
  const code = extractErrorCode(error);
  if (
    (code !== undefined && TRANSIENT_NETWORK_CODES.has(code)) ||
    (error.name === "TypeError" && TRANSIENT_FETCH_MESSAGE_RE.test(error.message))
  ) {
    return { disposition: "transient", kind: "network", message };
  }
  return { disposition: "permanent", kind: "unknown", message };
}

export function classifyPollError(error: unknown, secrets: readonly string[] = []): ClassifiedPollError {
  if (error instanceof EvalHttpError) return classifyHttpError(error, secrets);
  if (error instanceof EvalSchemaError) {
    return { disposition: "permanent", kind: error.kind, message: redactText(error.message, secrets) };
  }
  if (error instanceof SyntaxError) {
    return { disposition: "permanent", kind: "invalid_json", message: redactText(error.message, secrets) };
  }
  if (error instanceof Error) return classifyErrorInstance(error, secrets);
  return { disposition: "permanent", kind: "unknown", message: redactText(String(error), secrets) };
}
