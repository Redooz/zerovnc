import { describe, expect, test } from "bun:test";
import type { AppConfig } from "../../src/bootstrap/config.ts";
import { createModelRoutes, supportsExplicitCacheBreakpoint } from "../../src/bootstrap/models.ts";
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

describe("createModelRoutes", () => {
  test("enables explicit cache breakpoints only for anthropic models", () => {
    expect(supportsExplicitCacheBreakpoint("anthropic/claude-haiku-5.5")).toBe(true);
    expect(supportsExplicitCacheBreakpoint("deepseek/deepseek-v4.1-flash")).toBe(false);
  });

  test("wires providerSort, prompts, cache breakpoints, and retry policy into routes", async () => {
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
          return Response.json({
            model: "anthropic/claude-haiku-5.5",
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
        },
      },
    );

    expect(logs[0]?.message).toBe("models resolved");
    expect(routes.perceptionPromptVersion).toMatch(/^perception\.v\d+$/);
    const out = await routes.perception.primary.call({
      observationId: "obs-1",
      screenshot: createScreenshot({
        observationId: "obs-1",
        capturedAt: new Date(0),
        width: 10,
        height: 10,
        frameRevision: 1,
        rgba: new Uint8Array(10 * 10 * 4),
      }),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
    });
    expect(attempts).toBe(2);
    expect(logs.some((entry) => entry.message === "model call retried")).toBe(true);
    expect(seenBodies[0]?.provider).toEqual({ sort: "latency" });
    const messages = seenBodies[0]?.messages as Array<{ role: string; content: unknown }>;
    expect(Array.isArray(messages[0]?.content)).toBe(true);
    expect(out.metadata.promptVersion).toBe(routes.perceptionPromptVersion);
  });
});
