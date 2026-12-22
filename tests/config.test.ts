import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "../src/bootstrap/config.ts";

const TOKEN = "a-long-enough-bearer-token";

describe("loadConfig", () => {
  test("applies defaults and reads the task timeout", () => {
    const config = loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k" });
    expect(config.port).toBe(8080);
    expect(config.taskTimeoutMs).toBe(300_000);
    expect(config.databasePath).toBe("./data/agent.sqlite");
  });

  test("reports field names without echoing values", () => {
    const secretish = "tooshort-1";
    try {
      loadConfig({ AGENT_BEARER_TOKEN: secretish, OPENROUTER_API_KEY: "" });
      throw new Error("expected ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as Error).message;
      expect(message).toContain("AGENT_BEARER_TOKEN");
      expect(message).toContain("OPENROUTER_API_KEY");
      expect(message).not.toContain(secretish);
    }
  });

  test("provider routing is off by default and can be enabled", () => {
    const base = { AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k" };
    expect(loadConfig(base).providerSort).toBeNull();
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", OPENROUTER_PROVIDER_SORT: "throughput" }).providerSort).toBe("throughput");
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", OPENROUTER_PROVIDER_SORT: "latency" }).providerSort).toBe("latency");
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", OPENROUTER_PROVIDER_SORT: "price" }).providerSort).toBe("price");
    expect(() => loadConfig({ ...base, OPENROUTER_PROVIDER_SORT: "fastest" })).toThrow(ConfigError);
  });

  test("rejects a missing OpenRouter key and out-of-range port", () => {
    expect(() => loadConfig({ AGENT_BEARER_TOKEN: TOKEN })).toThrow(ConfigError);
    expect(() => loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", PORT: "70000" })).toThrow(ConfigError);
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", PORT: "1" }).port).toBe(1);
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", PORT: "65535" }).port).toBe(65535);
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", TASK_TIMEOUT_MS: "1000" }).taskTimeoutMs).toBe(1000);
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", TASK_TIMEOUT_MS: String(300_000 * 12) }).taskTimeoutMs).toBe(300_000 * 12);
  });

  test("model IDs default to the Phase 3 choices and can be overridden without code changes", () => {
    const defaults = loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k" }).models;
    expect(defaults).toEqual({
      perception: "anthropic/claude-haiku-5.5",
      perceptionFallback: "deepseek/deepseek-v4.1-flash",
      decision: "jev-latest",
      decisionFallback: "openai/gpt-6-luna-decisions",
      planner: "anthropic/claude-haiku-5.5",
      plannerFallback: "deepseek/deepseek-v4.1-flash",
    });
    const overridden = loadConfig({
      AGENT_BEARER_TOKEN: TOKEN,
      OPENROUTER_API_KEY: "k",
      PERCEPTION_MODEL: "google/gemini-x",
      DECISION_FALLBACK_MODEL: "openai/other-model",
    }).models;
    expect(overridden.perception).toBe("google/gemini-x");
    expect(overridden.decisionFallback).toBe("openai/other-model");
  });

  test("malformed model IDs are rejected at startup", () => {
    expect(() => loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", DECISION_MODEL: "bad model; drop" })).toThrow(/DECISION_MODEL/);
    expect(() => loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", PERCEPTION_MODEL: "" })).toThrow(ConfigError);
    expect(() => loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", TASK_TIMEOUT_MS: "500" })).toThrow(/TASK_TIMEOUT_MS/);
    expect(() => loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", TASK_TIMEOUT_MS: String(300_000 * 12 + 1) })).toThrow(/TASK_TIMEOUT_MS/);
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", LEARNING_ENABLED: "true" }).learningEnabled).toBe(true);
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", LEARNING_ENABLED: "false" }).learningEnabled).toBe(false);
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", OPENROUTER_PROVIDER_SORT: "none" }).providerSort).toBeNull();
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", DATABASE_PATH: "/tmp/a.db", ARTIFACT_DIR: "/tmp/art" })).toMatchObject({
      databasePath: "/tmp/a.db",
      artifactDir: "/tmp/art",
    });
    expect(() => loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", PORT: "0" })).toThrow(/PORT/);
    expect(() => loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", DATABASE_PATH: "" })).toThrow(/DATABASE_PATH/);
    expect(() => loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", ARTIFACT_DIR: "" })).toThrow(/ARTIFACT_DIR/);
    expect(() => loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "" })).toThrow(/OPENROUTER_API_KEY/);
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k", ARTIFACT_DIR: "./art" }).artifactDir).toBe("./art");
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k" }).artifactDir).toBe("./artifacts");
    expect(loadConfig({ AGENT_BEARER_TOKEN: TOKEN, OPENROUTER_API_KEY: "k" }).learningEnabled).toBe(false);
  });
});
