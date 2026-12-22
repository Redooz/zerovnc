import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { MAX_TOOL_CALLS_PER_CYCLE, ToolSet, type ToolInvocationRecord } from "../../src/application/tools/contract.ts";

function makeTool(overrides: {
  name?: string;
  acts?: boolean;
  run?: () => Promise<{ status: "ok" | "refused" | "failed"; message: string; subject?: string }>;
} = {}) {
  return {
    name: overrides.name ?? "ping",
    version: "v2",
    description: "Ping tool",
    input: z.object({ count: z.number().int().min(1) }),
    acts: overrides.acts ?? false,
    run: overrides.run ?? (async () => ({ status: "ok" as const, message: "pong" })),
  };
}

describe("ToolSet", () => {
  test("rejects duplicate tool names and reports version and JSON schema descriptors", () => {
    const records: ToolInvocationRecord[] = [];
    expect(() => new ToolSet([makeTool(), makeTool()], { now: () => 0, onInvocation: (r) => records.push(r) })).toThrow(
      "duplicate tool name: ping",
    );
    const set = new ToolSet([makeTool({ name: "a" }), makeTool({ name: "b", acts: true })], {
      now: () => 0,
      onInvocation: (r) => records.push(r),
    });
    expect(set.version).toBe("a@v2,b@v2");
    expect(set.descriptors().map((d) => ({ name: d.name, acts: d.acts }))).toEqual([
      { name: "a", acts: false },
      { name: "b", acts: true },
    ]);
  });

  test("handles unknown tools, invalid args, aborted signal, unexpected throws, subject forwarding, and cycle budget", async () => {
    const records: ToolInvocationRecord[] = [];
    let t = 10;
    const set = new ToolSet(
      [
        makeTool({ name: "ok_tool", acts: true, run: async () => ({ status: "ok", message: "done", subject: "sub" }) }),
        makeTool({ name: "boom", run: async () => { throw new TypeError("bad"); } }),
      ],
      { now: () => (t += 5), onInvocation: (r) => records.push(r) },
    );

    const signal = new AbortController().signal;
    expect(await set.invoke("nope", {}, { invocationId: "i1", signal })).toEqual({
      status: "failed",
      message: 'unknown tool "nope"',
    });
    expect(records.at(-1)).toMatchObject({ version: "unknown", reason: "unknown tool", durationMs: 5 });

    const invalid = await set.invoke("ok_tool", { count: 0 }, { invocationId: "i2", signal });
    expect(invalid.status).toBe("failed");
    expect(invalid.message).toContain("invalid input for ok_tool");

    const aborted = new AbortController();
    aborted.abort();
    expect(await set.invoke("ok_tool", { count: 1 }, { invocationId: "i3", signal: aborted.signal })).toEqual({
      status: "refused",
      message: "the task is stopping; no action was taken",
    });

    expect(await set.invoke("boom", { count: 1 }, { invocationId: "i4", signal })).toEqual({
      status: "failed",
      message: "boom failed unexpectedly (TypeError)",
    });

    expect(set.shouldEndCycle()).toBe(false);
    expect(await set.invoke("ok_tool", { count: 1 }, { invocationId: "i5", signal })).toMatchObject({
      status: "ok",
      subject: "sub",
    });
    expect(set.shouldEndCycle()).toBe(true);
    expect(records.at(-1)).toMatchObject({ subject: "sub", reason: null });

    for (let i = 0; i < MAX_TOOL_CALLS_PER_CYCLE; i++) {
      await set.invoke("ok_tool", { count: 1 }, { invocationId: `b-${i}`, signal });
    }
    expect(records.at(-1)).toMatchObject({ status: "refused", reason: "cycle budget" });

    set.beginCycle();
    expect(set.shouldEndCycle()).toBe(false);
    expect((await set.invoke("ok_tool", { count: 1 }, { invocationId: "after", signal })).status).toBe("ok");
  });
});
