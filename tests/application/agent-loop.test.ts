import { describe, expect, test } from "bun:test";
import {
  nextStepAfterVerification,
  MAX_CYCLES,
  MAX_IDLE_CYCLES,
  runAgentLoop,
  type LoopOutcome,
} from "../../src/application/agent/agent-loop.ts";
import { createTaskToolSet, type DesktopToolDeps } from "../../src/application/tools/desktop-tools.ts";
import { TaskRunState } from "../../src/application/tools/run-state.ts";
import { GroundingService } from "../../src/application/grounding/grounding-service.ts";
import { PerceiveScreen } from "../../src/application/perception/perceive-screen.ts";
import { transcriptChars } from "../../src/application/agent/transcript.ts";
import type { ObservedElement } from "../../src/domain/perception/observation.ts";
import { ScriptedPlanner, chooseElement, decisionRoute, perceptionRoute, TEST_ELEMENTS, type ToolCallSpec } from "../support/agent-doubles.ts";
import { fakeDesktop, inputsOf, type FakeDesktop } from "../support/fake-desktop.ts";

const INSTRUCTION = "Registra al cliente Ana Torres con teléfono 3157654321.";
const PASSWORD = "clave-secreta-del-escritorio";

interface Run {
  readonly outcome: LoopOutcome;
  readonly planner: ScriptedPlanner;
  readonly desk: FakeDesktop;
  readonly traces: Array<{ kind: string; payload: Record<string, unknown> }>;
}

async function run(
  script: (input: Parameters<ConstructorParameters<typeof ScriptedPlanner>[0]>[0], cycle: number) => Promise<readonly ToolCallSpec[] | "end" | "error">,
  opts: { elements?: ObservedElement[]; level?: string | (() => string); choose?: (r: never) => string; deadlineInMs?: number } = {},
): Promise<Run> {
  const desk = fakeDesktop({ deadlineInMs: opts.deadlineInMs });
  const state = new TaskRunState();
  const perception = new PerceiveScreen({
    primary: perceptionRoute(opts.elements ?? TEST_ELEMENTS),
    fallback: perceptionRoute(opts.elements ?? TEST_ELEMENTS),
    timeoutMs: 5_000,
  });
  const decision = decisionRoute({ level: opts.level, choose: opts.choose as never });
  const grounding = new GroundingService({ primary: decision, fallback: decision, timeoutMs: 5_000 });
  const deadlineAt = new Date(desk.clock.now().getTime() + (opts.deadlineInMs ?? 300_000));
  const toolDeps: DesktopToolDeps = {
    taskId: "task-1",
    executor: desk.executor,
    perception,
    grounding,
    state,
    clock: desk.clock,
    deadlineAt,
    signal: desk.controller.signal,
  };
  const tools = createTaskToolSet(toolDeps, { now: () => desk.clock.now().getTime(), onInvocation: () => {} });
  const planner = new ScriptedPlanner(script);
  const traces: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const outcome = await runAgentLoop({
    instruction: INSTRUCTION,
    planner,
    tools,
    toolDeps,
    clock: desk.clock,
    signal: desk.controller.signal,
    deadlineAt,
    trace: (kind, payload) => traces.push({ kind, payload }),
    onModelCall: () => {},
    secrets: [PASSWORD],
  });
  return { outcome, planner, desk, traces };
}

const VERIFY_CONDITIONS = { goal: "Registrar a Ana", completion_conditions: ["Ana Torres appears in the client list"] };

describe("the only path to done is current verification", () => {
  test("done after verification passes with no input since", async () => {
    const r = await run(async (_input, cycle) => (cycle === 1 ? [{ name: "set_plan", args: VERIFY_CONDITIONS }, { name: "verify_result", args: {} }] : "end"));
    expect(r.outcome).toEqual({
      kind: "finished",
      status: "done",
      summary: "Task completed. Verified conditions: Ana Torres appears in the client list.",
    });
    expect(r.planner.cycles).toBe(1);
  });

  test("a planner that stops without a plan cannot complete the task: it stalls after two idle turns", async () => {
    const r = await run(async () => "end");
    expect(r.outcome).toEqual({
      kind: "finished",
      status: "failed",
      summary: "The planner finished without recording a verifiable plan; the task was not completed.",
    });
    expect(r.planner.cycles).toBe(MAX_IDLE_CYCLES);
    expect(r.traces.map((t) => t.kind)).toContain("stalled");
    expect((r.planner.seen[1]!.at(-1) as { text: string }).text).toContain("Plan: none yet");
  });

  test("a planner that keeps working without ever verifying ends at the cycle limit", async () => {
    const r = await run(async () => [{ name: "observe_screen", args: {} }]);
    expect(r.outcome).toEqual({
      kind: "finished",
      status: "failed",
      summary: "The task did not finish within the allowed number of steps; the result was not confirmed.",
    });
    expect(r.planner.cycles).toBe(MAX_CYCLES);
  });

  test("input after a passing verification voids it: the task does not complete", async () => {
    const r = await run(
      async (_input, cycle) => {
        if (cycle === 1) return [{ name: "set_plan", args: VERIFY_CONDITIONS }, { name: "verify_result", args: {} }, { name: "click_control", args: { control: "Guardar" } }];
        return [{ name: "report_blocker", args: { reason: "no se comprobó el cambio" } }];
      },
    );
    expect(r.outcome).toEqual({ kind: "finished", status: "failed", summary: "The task could not be completed: no se comprobó el cambio" });
    expect(inputsOf(r.desk.log).length).toBeGreaterThan(0);
  });

  test("a verification with an unsupported condition does not complete the task", async () => {
    const r = await run(
      async (_input, cycle) => (cycle === 1 ? [{ name: "set_plan", args: VERIFY_CONDITIONS }, { name: "verify_result", args: {} }] : [{ name: "report_blocker", args: { reason: "falta el cliente" } }]),
      { level: "not_supported" },
    );
    expect(r.outcome).toEqual({ kind: "finished", status: "failed", summary: "The task could not be completed: falta el cliente" });
    expect((r.planner.seen[1]!.at(-1) as { text: string }).text).toContain("not passed");
  });
});

describe("failures end the task with a reason and no hidden success", () => {
  test("a blocker ends the task as failed, with secrets redacted from the summary", async () => {
    const r = await run(async () => [{ name: "report_blocker", args: { reason: `dos clientes llamados Ana; clave ${PASSWORD}` } }]);
    expect(r.outcome).toEqual({ kind: "finished", status: "failed", summary: "The task could not be completed: dos clientes llamados Ana; clave [redacted]" });
  });

  test("two planner failures in a row end the task", async () => {
    const r = await run(async () => "error");
    expect(r.outcome).toEqual({
      kind: "finished",
      status: "failed",
      summary: "The planner did not respond properly; the task was not completed.",
    });
    expect(r.planner.cycles).toBe(2);
  });

  test("an unreadable screen three times in a row ends the task before any input", async () => {
    const r = await run(async () => "end", { elements: [] });
    expect(r.outcome).toEqual({
      kind: "finished",
      status: "failed",
      summary: "Could not read the desktop screen; the task was not completed.",
    });
    expect(r.planner.cycles).toBe(0);
    expect(inputsOf(r.desk.log)).toEqual([]);
  });

  test("a deadline that leaves too little time stops the task before observing or acting", async () => {
    const r = await run(async () => "end", { deadlineInMs: 1_000 });
    expect(r.outcome).toEqual({
      kind: "finished",
      status: "failed",
      summary: "The task reached its time limit; desktop interaction was stopped.",
    });
    expect(r.traces.map((t) => t.kind)).toContain("deadline_reached");
    expect(inputsOf(r.desk.log)).toEqual([]);
    expect(r.planner.cycles).toBe(0);
  });
});

describe("execution cycle and replanning", () => {
  test("a refused action is shown to the next planning cycle, which can replan", async () => {
    const r = await run(
      async (_input, cycle) => {
        if (cycle === 1) return [{ name: "set_plan", args: VERIFY_CONDITIONS }, { name: "click_control", args: { control: "Eliminar" } }];
        return [{ name: "report_blocker", args: { reason: "no encuentro el control" } }];
      },
      { choose: chooseElement("missing") },
    );
    expect(r.outcome.kind).toBe("finished");
    const next = r.planner.seen[1]!.map((entry) => ("text" in entry ? entry.text : "")).join("\n");
    expect(next).toContain("click_control: refused");
    expect(inputsOf(r.desk.log)).toEqual([]);
  });

  test("each cycle starts from a fresh observation after an action", async () => {
    const r = await run(
      async (_input, cycle) => (cycle === 1 ? [{ name: "observe_screen", args: {} }, { name: "press_key", args: { key: "Tab" } }] : [{ name: "report_blocker", args: { reason: "fin" } }]),
    );
    expect(r.outcome.kind).toBe("finished");
    const log = r.desk.log;
    const tab = log.indexOf("key:down:65289");
    expect(log.slice(tab).includes("capture")).toBe(true);
  });

  test("long histories are compacted before planning and the instruction stays pinned", async () => {
    const longLabel = "Registro de cliente con datos largos y repetidos ".repeat(3);
    const many: ObservedElement[] = Array.from({ length: 80 }, (_, i) => ({
      id: `e${i}`,
      label: `${longLabel} ${i}`,
      kind: "text" as const,
      value: { state: "text" as const, text: longLabel },
      box: { x: 0, y: 0, w: 1, h: 1 },
      visible: true,
    }));
    const r = await run(async () => [{ name: "observe_screen", args: {} }], { elements: many });
    expect(r.traces.some((t) => t.kind === "compaction")).toBe(true);
    const last = r.planner.seen.at(-1)!;
    expect(last[0]).toEqual({ kind: "user", text: INSTRUCTION, pinned: true });
    expect(transcriptChars(last)).toBeLessThanOrEqual(160_000 + 20_000);
  });
});

describe("recovery after a failed verification", () => {
  test("a partial verdict is followed by steering, a revised plan, and a passing verification", async () => {
    let level = "partial";
    const r = await run(
      async (_input, cycle) => {
        if (cycle === 1) return [{ name: "set_plan", args: { goal: "Contar", completion_conditions: ["El total aparece en pantalla"] } }, { name: "verify_result", args: {} }];
        if (cycle === 2) {
          level = "supported";
          return [{ name: "set_plan", args: { goal: "Contar", completion_conditions: ["La lista filtrada se muestra"] } }, { name: "verify_result", args: {} }];
        }
        return "end";
      },
      { level: () => level },
    );
    expect((r.planner.seen[1]!.at(-1) as { text: string }).text).toContain("Next: act to make the unsupported fact visible");
    expect(r.outcome).toEqual({
      kind: "finished",
      status: "done",
      summary: "Task completed. Verified conditions: La lista filtrada se muestra.",
    });
    expect(r.planner.cycles).toBe(2);
  });

  test("steering is shown only while verification is failing or stale", () => {
    const state = new TaskRunState();
    expect(nextStepAfterVerification(state)).toBeNull();
    state.setPlan({ goal: "g", steps: [], completionConditions: ["c"] });
    state.verification = { observationId: "o", inputVersion: 0, planVersion: 1, results: [{ condition: "c", level: "partial" }] };
    expect(nextStepAfterVerification(state)).toContain("revise the plan with set_plan");
    state.verification = { observationId: "o", inputVersion: 0, planVersion: 1, results: [{ condition: "c", level: "supported" }] };
    expect(nextStepAfterVerification(state)).toBeNull();
    state.recordInput();
    expect(nextStepAfterVerification(state)).toContain("call verify_result again");
  });
});

describe("the loop verifies when the planner stops", () => {
  const PLAN = { name: "set_plan", args: { goal: "Contar", completion_conditions: ["La lista filtrada se muestra"] } };

  test("a planner that records a plan and stops without verifying is verified by the loop", async () => {
    const r = await run(async (_input, cycle) => (cycle === 1 ? [PLAN] : "end"), { level: "supported" });
    expect(r.outcome).toEqual({
      kind: "finished",
      status: "done",
      summary: "Task completed. Verified conditions: La lista filtrada se muestra.",
    });
    const verification = r.traces.filter((t) => t.kind === "verification");
    expect(verification).toHaveLength(1);
    expect(verification[0]!.payload).toMatchObject({ source: "loop", status: "ok" });
    expect(r.planner.cycles).toBe(1);
    expect(r.traces.find((t) => t.kind === "verification")?.payload).toMatchObject({
      cycle: 1,
      source: "loop",
      status: "ok",
      results: [{ condition: "La lista filtrada se muestra", level: "supported" }],
    });
  });

  test("the loop's verdict is not the planner's claim: unsupported evidence keeps the task open and is shown to the planner", async () => {
    const r = await run(async (_input, cycle) => (cycle === 1 ? [PLAN] : [{ name: "report_blocker", args: { reason: "sin evidencia" } }]), { level: "partial" });
    expect(r.outcome).toEqual({ kind: "finished", status: "failed", summary: "The task could not be completed: sin evidencia" });
    const state = (r.planner.seen[1]!.at(-1) as { text: string }).text;
    expect(state).toContain("not passed");
    expect(state).toContain("verify_result (automatic): ok");
  });

  test("two idle turns after failed verification end the task, naming what was not confirmed", async () => {
    const r = await run(async (_input, cycle) => (cycle === 1 ? [PLAN] : "end"), { level: "partial" });
    expect(r.outcome.kind).toBe("finished");
    if (r.outcome.kind !== "finished") return;
    expect(r.outcome.status).toBe("failed");
    expect(r.outcome.summary).toContain("La lista filtrada se muestra (partial)");
    expect(r.planner.cycles).toBe(3);
    expect(r.traces.filter((t) => t.kind === "verification")).toHaveLength(1);
    expect(r.traces.map((t) => t.kind)).toContain("stalled");
  });

  test("an idle turn followed by real work does not stall the task", async () => {
    const r = await run(
      async (_input, cycle) => {
        if (cycle === 1) return [PLAN];
        if (cycle === 2) return "end";
        return [{ name: "report_blocker", args: { reason: "fin" } }];
      },
      { level: "partial" },
    );
    expect(r.outcome).toEqual({ kind: "finished", status: "failed", summary: "The task could not be completed: fin" });
    expect(r.traces.map((t) => t.kind)).not.toContain("stalled");
  });

  test("a single planner error resets after a successful turn, and pre-aborted signal returns stopped", async () => {
    let verifyCalls = 0;
    const r = await run(
      async (_input, cycle) => {
        if (cycle === 1) return "error";
        if (cycle === 2) return [PLAN];
        if (cycle === 3) return "error";
        if (cycle === 4) return [{ name: "verify_result", args: {} }];
        return "end";
      },
      { level: () => (++verifyCalls === 1 ? "partial" : "supported") },
    );
    expect(r.outcome).toEqual({
      kind: "finished",
      status: "done",
      summary: "Task completed. Verified conditions: La lista filtrada se muestra.",
    });
    expect(r.planner.cycles).toBe(4);

    const desk = fakeDesktop();
    desk.controller.abort();
    const state = new TaskRunState();
    const perception = new PerceiveScreen({ primary: perceptionRoute(TEST_ELEMENTS), fallback: perceptionRoute(TEST_ELEMENTS), timeoutMs: 5_000 });
    const decision = decisionRoute();
    const grounding = new GroundingService({ primary: decision, fallback: decision, timeoutMs: 5_000 });
    const deadlineAt = new Date(desk.clock.now().getTime() + 60_000);
    const toolDeps: DesktopToolDeps = { taskId: "t", executor: desk.executor, perception, grounding, state, clock: desk.clock, deadlineAt, signal: desk.controller.signal };
    const tools = createTaskToolSet(toolDeps, { now: () => desk.clock.now().getTime(), onInvocation: () => {} });
    const stopped = await runAgentLoop({
      instruction: INSTRUCTION,
      planner: new ScriptedPlanner(async () => "end"),
      tools,
      toolDeps,
      clock: desk.clock,
      signal: desk.controller.signal,
      deadlineAt,
      trace: () => {},
      onModelCall: () => {},
      secrets: [],
    });
    expect(stopped).toEqual({ kind: "stopped" });
  });

  test("resets observeFailures after recovery, asserts trace payloads, and returns stopped on abort during observe", async () => {
    const desk = fakeDesktop();
    const state = new TaskRunState();
    let perceiveCalls = 0;
    const basePerception = new PerceiveScreen({ primary: perceptionRoute(TEST_ELEMENTS), fallback: perceptionRoute(TEST_ELEMENTS), timeoutMs: 5_000 });
    const flakyPerception = {
      async perceive(input: Parameters<PerceiveScreen["perceive"]>[0]) {
        perceiveCalls += 1;
        // Fail twice (below MAX_OBSERVE_FAILURES=3), recover on #3, then after press_key
        // clears the observation, fail twice more (#4, #5) and recover on #6 and verify (#7).
        if (perceiveCalls === 1 || perceiveCalls === 2 || perceiveCalls === 4 || perceiveCalls === 5) {
          return { status: "abstained" as const, reason: "no_grounded_elements" as const, detail: "0", fallbackReason: null };
        }
        return basePerception.perceive(input);
      },
    } as unknown as PerceiveScreen;
    const decision = decisionRoute({ level: "supported" });
    const grounding = new GroundingService({ primary: decision, fallback: decision, timeoutMs: 5_000 });
    const deadlineAt = new Date(desk.clock.now().getTime() + 60_000);
    const toolDeps: DesktopToolDeps = { taskId: "t", executor: desk.executor, perception: flakyPerception, grounding, state, clock: desk.clock, deadlineAt, signal: desk.controller.signal };
    const tools = createTaskToolSet(toolDeps, { now: () => desk.clock.now().getTime(), onInvocation: () => {} });
    const traces: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    let plannerTurns = 0;
    const out = await runAgentLoop({
      instruction: INSTRUCTION,
      planner: new ScriptedPlanner(async () => {
        plannerTurns += 1;
        return plannerTurns === 1
          ? [PLAN, { name: "press_key", args: { key: "Tab" } }]
          : [{ name: "verify_result", args: {} }];
      }),
      tools,
      toolDeps,
      clock: desk.clock,
      signal: desk.controller.signal,
      deadlineAt,
      trace: (kind, payload) => traces.push({ kind, payload }),
      onModelCall: () => {},
      secrets: [],
    });
    expect(out.kind).toBe("finished");
    if (out.kind === "finished") expect(out.status).toBe("done");
    expect(perceiveCalls).toBe(7);
    expect(traces.find((t) => t.kind === "tool_set")?.payload).toMatchObject({ tools: "desktop-tools.v2" });
    expect((traces.find((t) => t.kind === "tool_set")?.payload.tool_names as string[])).toContain("observe_screen");
    expect(traces.filter((t) => t.kind === "observation_attempt").map((t) => t.payload.status)).toEqual([
      "failed",
      "failed",
      "ok",
      "failed",
      "failed",
      "ok",
    ]);
    expect(traces.filter((t) => t.kind === "observation_attempt").map((t) => t.payload.cycle)).toEqual([1, 2, 3, 4, 5, 6]);

    const abortDesk = fakeDesktop();
    const abortState = new TaskRunState();
    const abortPerception = {
      async perceive() {
        abortDesk.controller.abort();
        return { status: "abstained" as const, reason: "no_grounded_elements" as const, detail: "0", fallbackReason: null };
      },
    } as unknown as PerceiveScreen;
    const abortDeps: DesktopToolDeps = { taskId: "t", executor: abortDesk.executor, perception: abortPerception, grounding, state: abortState, clock: abortDesk.clock, deadlineAt: new Date(abortDesk.clock.now().getTime() + 60_000), signal: abortDesk.controller.signal };
    const abortTools = createTaskToolSet(abortDeps, { now: () => abortDesk.clock.now().getTime(), onInvocation: () => {} });
    expect(
      await runAgentLoop({
        instruction: INSTRUCTION,
        planner: new ScriptedPlanner(async () => "end"),
        tools: abortTools,
        toolDeps: abortDeps,
        clock: abortDesk.clock,
        signal: abortDesk.controller.signal,
        deadlineAt: abortDeps.deadlineAt,
        trace: () => {},
        onModelCall: () => {},
        secrets: [],
      }),
    ).toEqual({ kind: "stopped" });
  });

  test("records exact deadline, stalled, and verification trace payloads and returns stopped if aborted during verify", async () => {
    const r = await run(async () => "end", { deadlineInMs: 1_000 });
    expect(r.traces.find((t) => t.kind === "deadline_reached")?.payload).toEqual({ while: "active" });

    const s = await run(async () => "end");
    expect(s.traces.find((t) => t.kind === "stalled")?.payload).toEqual({ cycle: MAX_IDLE_CYCLES, idle_cycles: MAX_IDLE_CYCLES });

    const desk = fakeDesktop();
    const state = new TaskRunState();
    let calls = 0;
    const basePerception = new PerceiveScreen({ primary: perceptionRoute(TEST_ELEMENTS), fallback: perceptionRoute(TEST_ELEMENTS), timeoutMs: 5_000 });
    const abortOnSecond = {
      async perceive(input: Parameters<PerceiveScreen["perceive"]>[0]) {
        calls += 1;
        if (calls === 2) desk.controller.abort();
        return basePerception.perceive(input);
      },
    } as unknown as PerceiveScreen;
    const decision = decisionRoute({ level: "partial" });
    const grounding = new GroundingService({ primary: decision, fallback: decision, timeoutMs: 5_000 });
    const deadlineAt = new Date(desk.clock.now().getTime() + 60_000);
    const deps: DesktopToolDeps = { taskId: "t", executor: desk.executor, perception: abortOnSecond, grounding, state, clock: desk.clock, deadlineAt, signal: desk.controller.signal };
    const tools = createTaskToolSet(deps, { now: () => desk.clock.now().getTime(), onInvocation: () => {} });
    expect(
      await runAgentLoop({
        instruction: INSTRUCTION,
        planner: new ScriptedPlanner(async (_i, cycle) => (cycle === 1 ? [PLAN] : "end")),
        tools,
        toolDeps: deps,
        clock: desk.clock,
        signal: desk.controller.signal,
        deadlineAt,
        trace: () => {},
        onModelCall: () => {},
        secrets: [],
      }),
    ).toEqual({ kind: "stopped" });
  });

  test("planner state snapshot caps visible elements, clips long text, shows verification/stale next steps, and caps progress", async () => {
    const longLabel = "L".repeat(140);
    const longValue = "V".repeat(140);
    const elements: ObservedElement[] = [
      { id: "e1", kind: "text_field", label: longLabel, value: { state: "text", text: longValue }, box: { x: 0, y: 0, w: 1, h: 1 }, visible: true, disabled: true },
      { id: "e2", kind: "text_field", label: "Empty", value: { state: "empty" }, box: { x: 0, y: 1, w: 1, h: 1 }, visible: true },
      { id: "e3", kind: "button", label: "Hidden", value: { state: "not_applicable" }, box: { x: 0, y: 2, w: 1, h: 1 }, visible: false },
      ...Array.from({ length: 85 }, (_, i) => ({
        id: `b${i}`,
        kind: "button" as const,
        label: `Btn ${i}`,
        value: { state: "not_applicable" as const },
        box: { x: 0, y: 0, w: 1, h: 1 },
        visible: true,
      })),
    ];
    const snapshots: string[] = [];
    await run(
      async (input, cycle) => {
        const last = input.entries.at(-1);
        if (last && last.kind === "user") snapshots.push(last.text);
        if (cycle === 1) return [PLAN, { name: "verify_result", args: {} }];
        if (cycle === 2) return [{ name: "press_key", args: { key: "Tab" } }];
        return [{ name: "report_blocker", args: { reason: "done" } }];
      },
      { elements, level: "partial" },
    );

    expect(snapshots[0]).toContain("Time left: 300 s.");
    expect(snapshots[0]).toContain("Plan: none yet. Call set_plan first.");
    expect(snapshots[0]).toContain("Observation obs-1 (fresh). Visible elements (80 shown):");
    expect(snapshots[0]).not.toContain('"Hidden"');
    expect(snapshots[0]).toContain(`- text_field "${"L".repeat(117)}..." = "${"V".repeat(117)}..." (disabled)`);
    expect(snapshots[0]).toContain('- text_field "Empty" (empty)');
    expect(snapshots[0]).toContain('- button "Btn 0"');
    expect(snapshots[0]).toContain("Verification: not run yet. Call verify_result when the completion conditions look met.");
    expect(snapshots[0]).toContain("Blocker: none");
    expect(snapshots[0]).toContain("Choose the next tool calls.");

    expect(snapshots[1]).toContain(`Plan goal: ${PLAN.args.goal}`);
    expect(snapshots[1]).toContain("- La lista filtrada se muestra");
    expect(snapshots[1]).toContain("Verification: not passed. Not supported: La lista filtrada se muestra (partial).");
    expect(snapshots[1]).toContain("Next: act to make the unsupported fact visible on screen");

    expect(snapshots[2]).toContain("Verification: stale: the screen or plan changed after it. Call verify_result again.");
    expect(snapshots[2]).toContain("Next: call verify_result again before finishing.");
    expect(snapshots[2]).toContain("Recent tool results:");
  });

  test("planner state snapshot slices recent tool results to the last 10 entries and clips long messages", async () => {
    const snapshots: string[] = [];
    await run(
      async (input, cycle) => {
        const last = input.entries.at(-1);
        if (last && last.kind === "user") snapshots.push(last.text);
        if (cycle <= 11) {
          return [{ name: "set_plan", args: { goal: `g-${cycle}`, completion_conditions: [cycle === 11 ? "M".repeat(220) : `cond-${cycle}`] } }];
        }
        if (cycle === 12) return [{ name: "report_blocker", args: { reason: "done" } }];
        return "end";
      },
      { level: "partial" },
    );
    const afterEleven = snapshots[11]!;
    expect(afterEleven).toContain("Recent tool results:");
    expect(afterEleven).toContain("- verify_result (automatic):");
    const shownLines = afterEleven
      .split("\n")
      .slice(afterEleven.split("\n").indexOf("Recent tool results:") + 1)
      .filter((line) => line.startsWith("- "));
    expect(shownLines).toHaveLength(10);
    expect(shownLines.some((line) => line.includes("observe_screen"))).toBe(false);
    expect(shownLines.at(-1)).toMatch(/\.\.\.$/);
  });

  test("planner state snapshot floors fractional remaining seconds", async () => {
    const desk = fakeDesktop({ deadlineInMs: 10_900 });
    const state = new TaskRunState();
    const perception = new PerceiveScreen({ primary: perceptionRoute(TEST_ELEMENTS), fallback: perceptionRoute(TEST_ELEMENTS), timeoutMs: 5_000 });
    const decision = decisionRoute();
    const grounding = new GroundingService({ primary: decision, fallback: decision, timeoutMs: 5_000 });
    const deadlineAt = new Date(desk.clock.now().getTime() + 10_900);
    const toolDeps: DesktopToolDeps = { taskId: "t", executor: desk.executor, perception, grounding, state, clock: desk.clock, deadlineAt, signal: desk.controller.signal };
    const tools = createTaskToolSet(toolDeps, { now: () => desk.clock.now().getTime(), onInvocation: () => {} });
    const snapshots: string[] = [];
    await runAgentLoop({
      instruction: INSTRUCTION,
      planner: new ScriptedPlanner(async (input) => {
        const last = input.entries.at(-1);
        if (last && last.kind === "user") snapshots.push(last.text);
        return "end";
      }),
      tools,
      toolDeps,
      clock: desk.clock,
      signal: desk.controller.signal,
      deadlineAt,
      trace: () => {},
      onModelCall: () => {},
      secrets: [],
    });
    expect(snapshots[0]).toContain("Time left: 10 s.");
  });

  test("planner state formatting handles exact 120-char labels, whitespace collapsing, non-disabled elements, and planner abort/text traces", async () => {
    const exact120 = "A".repeat(120);
    const elements: ObservedElement[] = [
      { id: "e1", kind: "button", label: "Save   Now", value: { state: "not_applicable" }, box: { x: 0, y: 0, w: 1, h: 1 }, visible: true, disabled: false },
      { id: "e2", kind: "text_field", label: exact120, value: { state: "text", text: "ok" }, box: { x: 0, y: 1, w: 1, h: 1 }, visible: true },
    ];
    const snapshots: string[] = [];
    const r = await run(
      async (input, cycle) => {
        const last = input.entries.at(-1);
        if (last && last.kind === "user") snapshots.push(last.text);
        if (cycle === 1) return [PLAN, { name: "verify_result", args: {} }];
        return "end";
      },
      { elements, level: "supported", deadlineInMs: 3_000 },
    );
    expect(r.outcome.kind).toBe("finished");
    expect(snapshots[0]).toContain("Time left: 3 s.");
    expect(snapshots[0]).toContain('- button "Save Now"');
    expect(snapshots[0]).not.toContain("(disabled)");
    expect(snapshots[0]).not.toContain("(empty)");
    expect(snapshots[0]).toContain(`- text_field "${exact120}" = "ok"`);

    const desk = fakeDesktop();
    const state = new TaskRunState();
    const perception = new PerceiveScreen({ primary: perceptionRoute(TEST_ELEMENTS), fallback: perceptionRoute(TEST_ELEMENTS), timeoutMs: 5_000 });
    const decision = decisionRoute();
    const grounding = new GroundingService({ primary: decision, fallback: decision, timeoutMs: 5_000 });
    const deadlineAt = new Date(desk.clock.now().getTime() + 60_000);
    const deps: DesktopToolDeps = { taskId: "t", executor: desk.executor, perception, grounding, state, clock: desk.clock, deadlineAt, signal: desk.controller.signal };
    const tools = createTaskToolSet(deps, { now: () => desk.clock.now().getTime(), onInvocation: () => {} });
    const abortTraces: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    expect(
      await runAgentLoop({
        instruction: INSTRUCTION,
        planner: {
          async runCycle() {
            return { appended: [], text: "stopping", stop: "aborted", failure: null, promptVersion: "p.v1", toolCalls: 0 };
          },
        },
        tools,
        toolDeps: deps,
        clock: desk.clock,
        signal: desk.controller.signal,
        deadlineAt,
        trace: (kind, payload) => abortTraces.push({ kind, payload }),
        onModelCall: () => {},
        secrets: [],
      }),
    ).toEqual({ kind: "stopped" });
    expect(abortTraces.find((t) => t.kind === "planner_cycle" && t.payload.phase === "end")?.payload).toMatchObject({
      cycle: 1,
      phase: "end",
      stop: "aborted",
    });
    expect(abortTraces.find((t) => t.kind === "plan")?.payload).toEqual({ cycle: 1, text: "stopping" });

    const textTraces: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    await runAgentLoop({
      instruction: INSTRUCTION,
      planner: {
        async runCycle() {
          return { appended: [], text: "planner thought", stop: "end_of_turn", failure: null, promptVersion: "p.v1", toolCalls: 0 };
        },
      },
      tools,
      toolDeps: deps,
      clock: desk.clock,
      signal: desk.controller.signal,
      deadlineAt,
      trace: (kind, payload) => textTraces.push({ kind, payload }),
      onModelCall: () => {},
      secrets: [],
    });
    expect(textTraces.find((t) => t.kind === "plan")?.payload).toEqual({
      cycle: 1,
      text: "planner thought",
    });
    expect(textTraces.find((t) => t.kind === "planner_cycle" && t.payload.phase === "start")?.payload).toMatchObject({
      cycle: 1,
      phase: "start",
      entries: 2,
    });
    expect(textTraces.find((t) => t.kind === "planner_cycle" && t.payload.phase === "end")?.payload).toEqual({
      cycle: 1,
      phase: "end",
      stop: "end_of_turn",
      tool_calls: 0,
      prompt_version: "p.v1",
      failure: null,
    });
  });
});
