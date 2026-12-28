import type { EvalTelemetryBundle, EvalTelemetrySink, LabelSnapshot, LabelSource } from "../ports.ts";
import { redactText, redactValue } from "../redaction.ts";
import { describeError } from "../runner/poll-errors.ts";
import { buildLangfuseIngestionBatch, mapLangfuseScoresToSnapshot } from "./langfuse-mapping.ts";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface LangfuseAdapterConfig {
  readonly baseUrl: string;
  readonly publicKey: string;
  readonly secretKey: string;
  readonly secrets?: readonly string[];
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly maxPages?: number;
}

export interface LangfuseEnvFactoryOptions {
  readonly secrets?: readonly string[];
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly maxPages?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_PAGES = 100;
const PAGE_LIMIT = 100;

interface LangfuseScoresPage {
  readonly data: readonly unknown[];
  readonly totalPages?: number;
}

function parseScoresPage(body: unknown): LangfuseScoresPage {
  if (typeof body !== "object" || body === null || !("data" in body) || !Array.isArray(body.data)) {
    throw new Error("Langfuse scores response missing data array");
  }
  let totalPages: number | undefined;
  if ("meta" in body && typeof body.meta === "object" && body.meta !== null && "totalPages" in body.meta) {
    const raw = body.meta.totalPages;
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) totalPages = raw;
  }
  return { data: body.data, ...(totalPages === undefined ? {} : { totalPages }) };
}

export class NoopTelemetrySink implements EvalTelemetrySink {
  async recordTrial(): Promise<void> {}
}

export class LangfuseAdapter implements EvalTelemetrySink, LabelSource {
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly allSecrets: readonly string[];
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxPages: number;

  constructor(config: LangfuseAdapterConfig) {
    const baseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    const publicKey = config.publicKey.trim();
    const secretKey = config.secretKey.trim();
    if (baseUrl.length === 0 || publicKey.length === 0 || secretKey.length === 0) {
      throw new Error("LangfuseAdapter requires non-empty baseUrl, publicKey, and secretKey");
    }
    const encoded = btoa(`${publicKey}:${secretKey}`);
    this.baseUrl = baseUrl;
    this.authHeader = `Basic ${encoded}`;
    this.allSecrets = [publicKey, secretKey, encoded, ...(config.secrets ?? [])];
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxPages = config.maxPages ?? DEFAULT_MAX_PAGES;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error("LangfuseAdapter timeoutMs must be a positive finite number");
    }
    if (!Number.isInteger(this.maxPages) || this.maxPages < 1) {
      throw new Error("LangfuseAdapter maxPages must be a positive integer");
    }
  }

  async recordTrial(bundle: EvalTelemetryBundle): Promise<void> {
    const payload = buildLangfuseIngestionBatch(bundle, this.allSecrets);
    const url = `${this.baseUrl}/api/public/ingestion`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: this.authHeader,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Error(redactText(`Langfuse ingestion request failed: ${describeError(error)}`, this.allSecrets));
    }
    await this.assertIngestionAccepted(response);
  }

  private async assertIngestionAccepted(response: Response): Promise<void> {
    if (!response.ok) {
      const detail = await this.readSafeBodySnippet(response);
      throw new Error(
        redactText(
          `Langfuse ingestion failed with status ${response.status}${detail.length > 0 ? `: ${detail}` : ""}`,
          this.allSecrets,
        ),
      );
    }
    if (response.status !== 207) return;
    const body = await this.readJsonResponse(
      response,
      "Langfuse ingestion 207 response returned invalid JSON",
      "Langfuse ingestion 207 response read failed",
    );
    if (typeof body !== "object" || body === null || Array.isArray(body) || !("errors" in body) || !Array.isArray(body.errors)) {
      throw new Error("Langfuse ingestion 207 response returned invalid errors payload");
    }
    if (body.errors.length > 0) {
      const snippet = JSON.stringify(redactValue(body.errors, this.allSecrets)).trim().slice(0, 200);
      throw new Error(
        `Langfuse ingestion partially rejected ${body.errors.length} event(s): ${snippet}`,
      );
    }
  }

  async fetchLabels(options?: { readonly dataset?: string; readonly since?: string }): Promise<LabelSnapshot> {
    const collected: unknown[] = [];
    let page = 1;
    while (page <= this.maxPages) {
      const parsed = await this.fetchScoresPage(page, options);
      for (const item of parsed.data) collected.push(item);
      const reachedEnd =
        parsed.data.length === 0 ||
        (parsed.totalPages !== undefined ? page >= parsed.totalPages : parsed.data.length < PAGE_LIMIT);
      if (reachedEnd) {
        return mapLangfuseScoresToSnapshot(collected, new Date().toISOString(), this.allSecrets);
      }
      page += 1;
    }
    throw new Error(`Langfuse scores pagination exceeded maxPages (${this.maxPages})`);
  }

  private async fetchScoresPage(
    page: number,
    options: { readonly dataset?: string; readonly since?: string } | undefined,
  ): Promise<LangfuseScoresPage> {
    const params = new URLSearchParams({ page: String(page), limit: String(PAGE_LIMIT) });
    if (options?.since !== undefined && options.since.trim().length > 0) {
      params.set("fromTimestamp", options.since);
    }
    if (options?.dataset !== undefined && options.dataset.trim().length > 0) {
      params.set("traceTags", options.dataset);
    }
    const url = `${this.baseUrl}/api/public/scores?${params.toString()}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: { authorization: this.authHeader },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Error(redactText(`Langfuse scores request failed: ${describeError(error)}`, this.allSecrets));
    }
    if (!response.ok) {
      const detail = await this.readSafeBodySnippet(response);
      throw new Error(
        redactText(
          `Langfuse scores fetch failed with status ${response.status}${detail.length > 0 ? `: ${detail}` : ""}`,
          this.allSecrets,
        ),
      );
    }
    const body = await this.readJsonResponse(
      response,
      "Langfuse scores endpoint returned invalid JSON",
      "Langfuse scores response read failed",
    );
    return parseScoresPage(body);
  }

  private async readJsonResponse(
    response: Response,
    invalidJsonMessage: string,
    failurePrefix: string,
  ): Promise<unknown> {
    try {
      return await response.json();
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(invalidJsonMessage);
      }
      throw new Error(redactText(`${failurePrefix}: ${describeError(error)}`, this.allSecrets));
    }
  }

  private async readSafeBodySnippet(response: Response): Promise<string> {
    try {
      const text = await response.text();
      return redactText(text, this.allSecrets).trim().slice(0, 200);
    } catch {
      return "";
    }
  }
}

function readLangfuseConfig(
  env: Readonly<Record<string, string | undefined>>,
  options?: LangfuseEnvFactoryOptions,
): LangfuseAdapterConfig | null {
  const baseUrl = env.LANGFUSE_BASE_URL?.trim();
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  if (!baseUrl || !publicKey || !secretKey) return null;
  return {
    baseUrl,
    publicKey,
    secretKey,
    ...options,
  };
}

export function createTelemetrySinkFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options?: LangfuseEnvFactoryOptions,
): EvalTelemetrySink {
  const config = readLangfuseConfig(env, options);
  return config === null ? new NoopTelemetrySink() : new LangfuseAdapter(config);
}

export function createLabelSourceFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options?: LangfuseEnvFactoryOptions,
): LabelSource | null {
  const config = readLangfuseConfig(env, options);
  return config === null ? null : new LangfuseAdapter(config);
}
