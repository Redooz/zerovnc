import { z } from "zod";
import type { AppStateEvidence } from "../graders/app-state.ts";
import type { DesktopControl, DesktopResetOptions } from "../ports.ts";

const CheckResponseSchema = z.object({
  pass: z.boolean(),
  checks: z.array(
    z.object({
      name: z.string(),
      ok: z.boolean(),
      detail: z.string().optional(),
    }),
  ),
});

export class HttpDesktopControl implements DesktopControl {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly resetTimeoutMs: number = 60_000,
    private readonly checkTimeoutMs: number = 15_000,
  ) {}

  async reset(options?: DesktopResetOptions): Promise<void> {
    const hasBody = options !== undefined && (options.locale !== undefined || options.app !== undefined);
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      ...(hasBody ? { "content-type": "application/json" } : {}),
    };
    const response = await fetch(new URL("/__reset", this.baseUrl), {
      method: "POST",
      headers,
      ...(hasBody ? { body: JSON.stringify(options) } : {}),
      signal: AbortSignal.timeout(this.resetTimeoutMs),
    });
    if (!response.ok) {
      throw new Error(`POST /__reset failed with status ${response.status}`);
    }
  }

  async check(practice: unknown): Promise<AppStateEvidence> {
    try {
      const response = await fetch(new URL("/__check", this.baseUrl), {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify(practice),
        signal: AbortSignal.timeout(this.checkTimeoutMs),
      });
      if (!response.ok) {
        return { kind: "unavailable", reason: `POST /__check failed with status ${response.status}` };
      }
      const body: unknown = await response.json();
      const parsed = CheckResponseSchema.safeParse(body);
      if (!parsed.success) {
        return { kind: "unavailable", reason: "POST /__check returned an unexpected body" };
      }
      return { kind: "checked", pass: parsed.data.pass, checks: parsed.data.checks };
    } catch {
      return { kind: "unavailable", reason: "desktop checker unreachable" };
    }
  }
}
