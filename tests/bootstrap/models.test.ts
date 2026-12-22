import { describe, expect, test } from "bun:test";
import type { AppConfig } from "../../src/bootstrap/config.ts";
import { createModelRoutes } from "../../src/bootstrap/models.ts";
import { createScreenshot } from "../../src/domain/desktop/screenshot.ts";

function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3000,
    bearerToken: "tok-0123456789abcdef",
    openRouterApiKey: "sk-or-test-key",
    databasePath: ":memory:",
    artifactDir: "./artifacts-test",
    taskTimeoutMs: 300_000,
    providerSort: "latency",
    models: {
      perception: "anthropic/claude-haiku-5.5",
      perceptionFallback: "deepseek/deepseek-v4.1-flash",
      decision: "jev-latest",
      decisionFallback: "openai/gpt-6-luna-decisions",
      planner: "anthropic/claude-haiku-5.5",
      plannerFallback: "deepseek/deepseek-v4.1-flash",
    },
    ...overrides,
  };
}

function fakePerceptionResponse(model: string) {
  return Response.json({
    model,
    choices: [
      {
        message: {
          content: JSON.stringify({
            elements: [
              {
                id: "e1",
                label: "Save",
                kind: "button",
                value: { state: "not_applicable" },
                box: { x: 0, y: 0, w: 10, h: 10 },
                visible: true,
              },
            ],
            relations: [],
          }),
        },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 },
  });
}

function screenshot() {
  return createScreenshot({
    observationId: "obs-1",
    capturedAt: new Date(0),
    width: 10,
    height: 10,
    frameRevision: 1,
    rgba: new Uint8Array(10 * 10 * 4),
  });
}

describe("createModelRoutes", () => {
  test("wires providerSort, prompts, explicit cache breakpoints for anthropic only, and retry policy into routes", async () => {
    const logs: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const seenBodies: Array<Record<string, unknown>> = [];
    let attempts = 0;

    const routes = createModelRoutes(
      testConfig(),
      {
        info: (message, fields) => logs.push({ message, fields }),
        error: () => {},
      },
      {
        retry: { attempts: 2, backoffMs: 1 },
        fetchImpl: async (_url, init) => {
          attempts += 1;
          seenBodies.push(JSON.parse(String(init.body)));
          if (attempts === 1) return new Response("bad gateway", { status: 502 });
          return fakePerceptionResponse("anthropic/claude-haiku-5.5");
        },
      },
    );

    expect(logs[0]?.message).toBe("models resolved");
    expect(routes.perceptionPromptVersion).toMatch(/^perception\.v\d+$/);
    const primaryOut = await routes.perception.primary.call({
      observationId: "obs-1",
      screenshot: screenshot(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
    });
    expect(attempts).toBe(2);
    expect(logs.some((entry) => entry.message === "model call retried")).toBe(true);
    expect(seenBodies[0]?.provider).toEqual({ sort: "latency" });
    const primaryMessages = seenBodies[0]?.messages as Array<{ role: string; content: unknown }>;
    expect(primaryMessages[0]?.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "text", cache_control: { type: "ephemeral" } }),
      ]),
    );
    expect(primaryOut.metadata.promptVersion).toBe(routes.perceptionPromptVersion);

    await routes.perception.fallback.call({
      observationId: "obs-1",
      screenshot: screenshot(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
    });
    const fallbackMessages = seenBodies[2]?.messages as Array<{ role: string; content: unknown }>;
    expect(typeof fallbackMessages[0]?.content).toBe("string");
  });
});
