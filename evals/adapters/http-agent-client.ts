import { z } from "zod";
import type { AgentSubmission } from "../fixtures/schema.ts";
import type { AgentOutcome } from "../graders/index.ts";
import type { AgentClient, AgentHealth, RequestBudget } from "../ports.ts";
import { EvalHttpError, EvalSchemaError } from "../runner/poll-errors.ts";

const TaskAcceptedSchema = z.object({ task_id: z.string().min(1) });
const TaskStatusSchema = z.object({ status: z.string(), summary: z.string() });
const HealthResponseSchema = z.object({
  ok: z.boolean().optional(),
  learningEnabled: z.boolean().optional(),
  learning_enabled: z.boolean().optional(),
});

async function readJsonBody(response: Response, endpoint: string): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new EvalSchemaError("invalid_json", `${endpoint} returned invalid JSON: ${detail}`);
  }
}

export class HttpAgentClient implements AgentClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly requestTimeoutMs: number = 10_000,
  ) {}

  async submit(submission: AgentSubmission, budget?: RequestBudget): Promise<string> {
    const response = await fetch(new URL("/tasks", this.baseUrl), {
      method: "POST",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify(submission),
      signal: AbortSignal.timeout(this.limit(budget)),
    });
    if (!response.ok) {
      throw new EvalHttpError(response.status, `POST /tasks failed with status ${response.status}`);
    }
    const parsed = TaskAcceptedSchema.safeParse(await readJsonBody(response, "POST /tasks"));
    if (!parsed.success) {
      throw new EvalSchemaError("schema_mismatch", "POST /tasks returned an unexpected body");
    }
    return parsed.data.task_id;
  }

  async poll(taskId: string, budget?: RequestBudget): Promise<AgentOutcome> {
    const response = await fetch(new URL(`/tasks/${encodeURIComponent(taskId)}`, this.baseUrl), {
      headers: this.headers(),
      signal: AbortSignal.timeout(this.limit(budget)),
    });
    if (!response.ok) {
      throw new EvalHttpError(response.status, `GET /tasks/${taskId} failed with status ${response.status}`);
    }
    const parsed = TaskStatusSchema.safeParse(await readJsonBody(response, "GET /tasks/{id}"));
    if (!parsed.success) {
      throw new EvalSchemaError("schema_mismatch", "GET /tasks/{id} returned an unexpected body");
    }
    return parsed.data;
  }

  async health(budget?: RequestBudget): Promise<AgentHealth> {
    const response = await fetch(new URL("/health", this.baseUrl), {
      headers: this.headers(),
      signal: AbortSignal.timeout(this.limit(budget)),
    });
    if (!response.ok) {
      throw new EvalHttpError(response.status, `GET /health failed with status ${response.status}`);
    }
    const parsed = HealthResponseSchema.safeParse(await readJsonBody(response, "GET /health"));
    if (!parsed.success) {
      throw new EvalSchemaError("schema_mismatch", "GET /health returned an unexpected body");
    }
    const learningEnabled = parsed.data.learningEnabled ?? parsed.data.learning_enabled;
    return {
      ok: parsed.data.ok ?? true,
      ...(learningEnabled === undefined ? {} : { learningEnabled }),
    };
  }

  private limit(budget: RequestBudget | undefined): number {
    const remaining = budget?.timeoutMs ?? Number.POSITIVE_INFINITY;
    if (remaining <= 0) {
      throw new Error("request budget exhausted");
    }
    return Math.min(this.requestTimeoutMs, remaining);
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, ...extra };
  }
}
