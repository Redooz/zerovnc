import { afterEach, describe, expect, test } from "bun:test";
import { HttpAgentClient } from "../../evals/adapters/http-agent-client.ts";
import { HttpDesktopControl } from "../../evals/adapters/http-desktop-control.ts";
import { EvalHttpError, EvalSchemaError } from "../../evals/runner/poll-errors.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockFetch(handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response> | Response) {
  globalThis.fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => Promise.resolve(handler(input, init)),
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;
}

describe("HttpAgentClient contract", () => {
  test("submit returns task_id and throws typed EvalHttpError / EvalSchemaError on failures", async () => {
    const client = new HttpAgentClient("http://agent.local", "tok-123");
    const submission = { instruction: "Do thing", desktop: { url: "wss://d.local", password: "pw" } };

    mockFetch((url, init) => {
      expect(String(url)).toBe("http://agent.local/tasks");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toEqual({
        authorization: "Bearer tok-123",
        "content-type": "application/json",
      });
      return Response.json({ task_id: "task-99" });
    });
    expect(await client.submit(submission)).toBe("task-99");

    mockFetch(() => new Response("nope", { status: 401 }));
    await expect(client.submit(submission)).rejects.toBeInstanceOf(EvalHttpError);

    mockFetch(() => new Response("secret-token-xyz", { status: 200 }));
    let invalidJsonError: unknown;
    try {
      await client.submit(submission);
    } catch (error) {
      invalidJsonError = error;
    }
    expect(invalidJsonError).toMatchObject({
      name: "EvalSchemaError",
      kind: "invalid_json",
      message: "POST /tasks returned invalid JSON",
    });
    expect(String(invalidJsonError)).not.toContain("secret-token-xyz");

    mockFetch(() => Response.json({ wrong: true }));
    await expect(client.submit(submission)).rejects.toBeInstanceOf(EvalSchemaError);
  });

  test("poll returns outcome and throws typed EvalHttpError / EvalSchemaError on failures", async () => {
    const client = new HttpAgentClient("http://agent.local", "tok-123");

    mockFetch((url) => {
      expect(String(url)).toBe("http://agent.local/tasks/task%2F1");
      return Response.json({ status: "done", summary: "answer: 45" });
    });
    expect(await client.poll("task/1")).toEqual({ status: "done", summary: "answer: 45" });

    mockFetch(() => new Response("missing", { status: 404 }));
    await expect(client.poll("t1")).rejects.toMatchObject({
      name: "EvalHttpError",
      status: 404,
    });

    mockFetch(() => new Response("{bad-raw-secret", { status: 200 }));
    let pollInvalidJsonError: unknown;
    try {
      await client.poll("t1");
    } catch (error) {
      pollInvalidJsonError = error;
    }
    expect(pollInvalidJsonError).toMatchObject({
      name: "EvalSchemaError",
      kind: "invalid_json",
      message: "GET /tasks/{id} returned invalid JSON",
    });
    expect(String(pollInvalidJsonError)).not.toContain("bad-raw-secret");

    mockFetch(() => Response.json({ status: "done" }));
    await expect(client.poll("t1")).rejects.toMatchObject({
      name: "EvalSchemaError",
      kind: "schema_mismatch",
    });

    const timeoutErr = new DOMException("The operation timed out.", "TimeoutError");
    mockFetch(() => {
      const res = new Response("{}", { status: 200 });
      res.json = () => Promise.reject(timeoutErr);
      return res;
    });
    await expect(client.poll("t1")).rejects.toBe(timeoutErr);

    const resetErr = new TypeError("ECONNRESET");
    mockFetch(() => {
      const res = new Response("{}", { status: 200 });
      res.json = () => Promise.reject(resetErr);
      return res;
    });
    await expect(client.poll("t1")).rejects.toBe(resetErr);

    await expect(client.poll("t1", { timeoutMs: 0 })).rejects.toThrow("request budget exhausted");
  });

  test("health parses learningEnabled and learning_enabled safely", async () => {
    const client = new HttpAgentClient("http://agent.local", "tok-123");

    mockFetch((url) => {
      expect(String(url)).toBe("http://agent.local/health");
      return Response.json({ ok: true, learningEnabled: true });
    });
    expect(await client.health()).toEqual({ ok: true, learningEnabled: true });

    mockFetch(() => Response.json({ ok: true, learning_enabled: false }));
    expect(await client.health()).toEqual({ ok: true, learningEnabled: false });

    mockFetch(() => Response.json({ ok: false, learningEnabled: false }));
    expect(await client.health()).toEqual({ ok: false, learningEnabled: false });

    mockFetch(() => Response.json({ ok: true }));
    expect(await client.health()).toEqual({ ok: true });

    mockFetch(() => Response.json({ learning_enabled: false }));
    await expect(client.health()).rejects.toMatchObject({ name: "EvalSchemaError", kind: "schema_mismatch" });

    mockFetch(() => Response.json({}));
    await expect(client.health()).rejects.toMatchObject({ name: "EvalSchemaError", kind: "schema_mismatch" });

    mockFetch(() => new Response("err", { status: 503 }));
    await expect(client.health()).rejects.toMatchObject({ name: "EvalHttpError", status: 503 });

    mockFetch(() => Response.json({ ok: true, learningEnabled: "yes" }));
    await expect(client.health()).rejects.toMatchObject({ name: "EvalSchemaError", kind: "schema_mismatch" });

    mockFetch(() => Response.json({ ok: true, learningEnabled: false, learning_enabled: true }));
    await expect(client.health()).rejects.toMatchObject({
      name: "EvalSchemaError",
      kind: "schema_mismatch",
      message: "GET /health returned conflicting learningEnabled flags",
    });

    mockFetch(() => Response.json({ ok: true, learningEnabled: true, learning_enabled: true }));
    expect(await client.health()).toEqual({ ok: true, learningEnabled: true });
  });
});

describe("HttpDesktopControl contract", () => {
  test("reset sends optional locale and app JSON payload when provided", async () => {
    const control = new HttpDesktopControl("http://desktop.local", "cp-tok");

    mockFetch((url, init) => {
      expect(String(url)).toBe("http://desktop.local/__reset");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toEqual({ authorization: "Bearer cp-tok" });
      expect(init?.body).toBeUndefined();
      return new Response(null, { status: 204 });
    });
    await control.reset();

    mockFetch((url, init) => {
      expect(String(url)).toBe("http://desktop.local/__reset");
      expect(init?.headers).toEqual({
        authorization: "Bearer cp-tok",
        "content-type": "application/json",
      });
      expect(init?.body).toBe(JSON.stringify({ locale: "es_ES", app: "dolibarr" }));
      return new Response(null, { status: 200 });
    });
    await control.reset({ locale: "es_ES", app: "dolibarr" });

    mockFetch(() => new Response("boom", { status: 500 }));
    await expect(control.reset()).rejects.toThrow("POST /__reset failed with status 500");
  });

  test("check accepts strict English checks with optional detail and fails closed as unavailable", async () => {
    const control = new HttpDesktopControl("http://desktop.local", "cp-tok");

    mockFetch((url, init) => {
      expect(String(url)).toBe("http://desktop.local/__check");
      expect(init?.method).toBe("POST");
      return Response.json({
        pass: false,
        checks: [
          { name: "expected_diff", ok: false, detail: "missing row" },
          { name: "no_unrequested_changes", ok: true },
        ],
      });
    });
    expect(await control.check({ id: "E1" })).toEqual({
      kind: "checked",
      pass: false,
      checks: [
        { name: "expected_diff", ok: false, detail: "missing row" },
        { name: "no_unrequested_changes", ok: true },
      ],
    });

    mockFetch(() => new Response("err", { status: 502 }));
    expect(await control.check({ id: "E1" })).toEqual({
      kind: "unavailable",
      reason: "POST /__check failed with status 502",
    });

    mockFetch(() => Response.json({ pass: true, checks: [{ nombre: "spanish", ok: true }] }));
    expect(await control.check({ id: "E1" })).toEqual({
      kind: "unavailable",
      reason: "POST /__check returned an unexpected body",
    });

    mockFetch(() => {
      throw new TypeError("offline");
    });
    expect(await control.check({ id: "E1" })).toEqual({
      kind: "unavailable",
      reason: "desktop checker unreachable",
    });
  });
});
