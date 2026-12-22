import { afterEach, describe, expect, test } from "bun:test";
import {
  CANCELLED_SUMMARY,
  DEADLINE_SUMMARY,
  EXPIRED_QUEUE_SUMMARY,
  ExecuteTask,
} from "../../src/application/usecases/execute-task.ts";
import { ScriptedPlanner } from "../support/agent-doubles.ts";
import { stubModels } from "../support/agent-doubles.ts";
import { DesktopOwnership } from "../../src/application/desktop/desktop-ownership.ts";
import type { DesktopSession, DesktopSessionFactory } from "../../src/application/ports/desktop-session.ts";
import type { TaskRepository } from "../../src/application/ports/task-repository.ts";
import { TraceRecorder } from "../../src/application/trace/trace-recorder.ts";
import { abortError, DesktopError } from "../../src/domain/desktop/errors.ts";
import { createScreenshot } from "../../src/domain/desktop/screenshot.ts";
import type { DesktopAccess } from "../../src/domain/tasks/contracts.ts";
import { createTask, finishTask, type Task } from "../../src/domain/tasks/task.ts";
import { openDatabase } from "../../src/adapters/outbound/sqlite/database.ts";
import { SqliteTaskRepository } from "../../src/adapters/outbound/sqlite/sqlite-task-repository.ts";
import { SqliteTraceRepository } from "../../src/adapters/outbound/sqlite/sqlite-trace-repository.ts";
import type { ArtifactStore } from "../../src/application/ports/artifact-store.ts";

const clock = { now: () => new Date() };
const logger = { info() {}, error() {} };
const SECRET = "clave-escritorio-xyz";

class ScriptedDesks implements DesktopSessionFactory {
  readonly log: string[] = [];
  readonly gates = new Map<string, Promise<void>>();

  async connect(desktop: DesktopAccess, signal: AbortSignal): Promise<DesktopSession> {
    if (desktop.url.includes("refuse")) {
      throw new DesktopError("connection_failed", "refused");
    }
    const name = desktop.url;
    this.log.push(`connect:${name}`);
    const desks = this;
    return {
      screen: { width: 8, height: 8 },
      async capture(input) {
        desks.log.push(`capture:${name}`);
        const gate = desks.gates.get(name);
        if (gate) await Promise.race([gate, abortPromise(signal)]);
        if (desktop.url.includes("hang")) await abortPromise(signal);
        if (signal.aborted) throw abortError(signal);
        return createScreenshot({
          observationId: input.observationId,
          capturedAt: new Date(),
          width: 8,
          height: 8,
          frameRevision: 1,
          rgba: new Uint8Array(8 * 8 * 4),
        });
      },
      async pointer() {
        desks.log.push(`pointer:${name}`);
      },
      async key() {
        desks.log.push(`key:${name}`);
      },
      async close() {
        desks.log.push(`close:${name}`);
      },
    };
  }
}

function abortPromise(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(abortError(signal));
    signal.addEventListener("abort", () => reject(abortError(signal)), { once: true });
  });
}

class LoggingTaskRepository implements TaskRepository {
  constructor(
    private readonly inner: TaskRepository,
    private readonly log: string[],
  ) {}
  async save(task: Task): Promise<void> {
    if (task.status !== "in_progress") this.log.push(`save:${task.status}`);
    await this.inner.save(task);
  }
  findById(id: string) {
    return this.inner.findById(id);
  }
  findInProgress() {
    return this.inner.findInProgress();
  }
}

const openDatabases: Array<ReturnType<typeof openDatabase>> = [];

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()?.close();
});

function harness() {
  const database = openDatabase(":memory:");
  openDatabases.push(database);
  const desks = new ScriptedDesks();
  const repository = new LoggingTaskRepository(new SqliteTaskRepository(database), desks.log);
  const traceRepository = new SqliteTraceRepository(database);
  const trace = new TraceRecorder({ repository: traceRepository, clock, ids: counterIds(), logger });
  const artifacts: ArtifactStore = {
    async storeScreenshot() {
      return { ref: "x.png", sha256: "0", bytes: 0 };
    },
  };
  const models = stubModels();
  const planner = new ScriptedPlanner(async () => [{ name: "report_blocker", args: { reason: "prueba" } }]);
  const execute = new ExecuteTask({
    repository,
    clock,
    ids: counterIds(),
    ownership: new DesktopOwnership(clock),
    sessions: desks,
    trace,
    artifacts,
    agent: {
      planner,
      perception: { primary: models.perception.primary, fallback: models.perception.fallback, timeoutMs: 5_000 },
      perceptionCacheVersion: "test",
      grounding: { primary: models.decision.primary, fallback: models.decision.fallback, timeoutMs: 5_000 },
      frameCache: { maxEntries: 4, ttlMs: 60_000 },
    },
  });
  return { database, desks, repository, trace, traceRepository, execute };
}

let idCounter = 0;
function counterIds() {
  return { next: () => `id-${++idCounter}` };
}

async function newTask(
  h: ReturnType<typeof harness>,
  url: string,
  timeoutMs = 5_000,
): Promise<{ id: string; desktop: DesktopAccess }> {
  const task = createTask({ id: `t-${++idCounter}`, instruction: "Registra algo", now: new Date(), timeoutMs });
  await new SqliteTaskRepository(h.database).save(task);
  return { id: task.id, desktop: { url, password: SECRET } };
}

async function statusOf(h: ReturnType<typeof harness>, id: string) {
  return new SqliteTaskRepository(h.database).findById(id);
}

async function startHolder(h: ReturnType<typeof harness>, url: string) {
  const task = await newTask(h, url, 5_000);
  h.desks.gates.set(url, new Promise(() => {}));
  const controller = new AbortController();
  const done = h.execute.execute({ taskId: task.id, desktop: task.desktop, signal: controller.signal });
  await sleep(20);
  return { controller, done };
}

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

describe("task execution with desktop ownership", () => {
  test("observes once, closes the session, then stores the terminal status", async () => {
    const h = harness();
    const task = await newTask(h, "wss://desk-a");
    await h.execute.execute({ taskId: task.id, desktop: task.desktop, signal: new AbortController().signal });

    expect(h.desks.log).toEqual(["connect:wss://desk-a", "capture:wss://desk-a", "close:wss://desk-a", "save:failed"]);
    const stored = await statusOf(h, task.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.summary).toBe("The task could not be completed: prueba");
  });

  test("a queued task expires at its deadline without connecting to the desktop", async () => {
    const h = harness();
    const holder = await startHolder(h, "wss://desk-a");

    const waiting = await newTask(h, "wss://desk-a", 60);
    await h.execute.execute({ taskId: waiting.id, desktop: waiting.desktop, signal: new AbortController().signal });

    expect((await statusOf(h, waiting.id))?.summary).toBe(EXPIRED_QUEUE_SUMMARY);
    expect(h.desks.log.filter((entry) => entry.startsWith("connect"))).toEqual(["connect:wss://desk-a"]);
    expect(h.desks.log.some((entry) => entry.startsWith("capture") && entry.includes("desk-a") && entry !== "capture:wss://desk-a")).toBe(false);
    expect(h.desks.log.some((entry) => entry.startsWith("pointer") || entry.startsWith("key"))).toBe(false);
    holder.controller.abort();
    await holder.done;
  });

  test("a queued task that is cancelled never connects", async () => {
    const h = harness();
    const holder = await startHolder(h, "wss://desk-a");

    const waiting = await newTask(h, "wss://desk-a", 5_000);
    const controller = new AbortController();
    const pending = h.execute.execute({ taskId: waiting.id, desktop: waiting.desktop, signal: controller.signal });
    await sleep(10);
    controller.abort();
    await pending;

    expect((await statusOf(h, waiting.id))?.summary).toBe(CANCELLED_SUMMARY);
    expect(h.desks.log.filter((entry) => entry.startsWith("connect"))).toEqual(["connect:wss://desk-a"]);
    holder.controller.abort();
    await holder.done;
  });

  test("a connection failure ends the task without any input", async () => {
    const h = harness();
    const task = await newTask(h, "wss://refuse-me");
    await h.execute.execute({ taskId: task.id, desktop: task.desktop, signal: new AbortController().signal });

    const stored = await statusOf(h, task.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.summary).toContain("connection_failed");
    expect(stored?.summary).not.toContain(SECRET);
    expect(h.desks.log.some((entry) => entry.startsWith("pointer") || entry.startsWith("key"))).toBe(false);
  });

  test("a deadline during observation stops the desktop before the terminal status is stored", async () => {
    const h = harness();
    const task = await newTask(h, "wss://hang-desk", 60);
    await h.execute.execute({ taskId: task.id, desktop: task.desktop, signal: new AbortController().signal });

    expect((await statusOf(h, task.id))?.summary).toBe(DEADLINE_SUMMARY);
    const closeIndex = h.desks.log.indexOf("close:wss://hang-desk");
    const saveIndex = h.desks.log.indexOf("save:failed");
    expect(closeIndex).toBeGreaterThanOrEqual(0);
    expect(closeIndex).toBeLessThan(saveIndex);
  });

  test("tasks on different desktops run concurrently", async () => {
    const h = harness();
    const a = await startHolder(h, "wss://desk-a");
    const b = await startHolder(h, "wss://desk-b");
    expect(h.desks.log.filter((entry) => entry.startsWith("connect"))).toEqual([
      "connect:wss://desk-a",
      "connect:wss://desk-b",
    ]);
    a.controller.abort();
    b.controller.abort();
    await Promise.all([a.done, b.done]);
  });

  test("the trace records queue, lease, deadline, and disconnect events without the password", async () => {
    const h = harness();
    const task = await newTask(h, "wss://hang-desk", 60);
    await h.execute.execute({ taskId: task.id, desktop: task.desktop, signal: new AbortController().signal });
    await h.trace.flush(1_000);

    const kinds = (await h.traceRepository.forTask(task.id)).map((event) => event.kind);
    expect(kinds).toEqual(
      expect.arrayContaining(["task_started", "desktop_acquired", "desktop_connected", "deadline_reached", "desktop_released", "task_finished"]),
    );
    const everything = JSON.stringify(await h.traceRepository.forTask(task.id));
    expect(everything).not.toContain(SECRET);
  });

  test("missing or already-terminal tasks are no-ops", async () => {
    const h = harness();
    await h.execute.execute({ taskId: "missing-id", desktop: { url: "wss://desk-a", password: SECRET }, signal: new AbortController().signal });
    expect(h.desks.log).toEqual([]);

    const repo = new SqliteTaskRepository(h.database);
    const done = finishTask(createTask({ id: "already-done", instruction: "x", now: clock.now(), timeoutMs: 5_000 }), "done", "ok", clock.now());
    await repo.save(done);
    await h.execute.execute({ taskId: "already-done", desktop: { url: "wss://desk-a", password: SECRET }, signal: new AbortController().signal });
    expect(h.desks.log).toEqual([]);
    expect((await repo.findById("already-done"))?.status).toBe("done");
  });

  test("an unexpected error marks an in-progress task failed via failAfterError and rethrows", async () => {
    const h = harness();
    const task = await newTask(h, "wss://boom-desk");
    const failing = new ExecuteTask({
      repository: h.repository,
      clock,
      ids: counterIds(),
      ownership: new DesktopOwnership(clock),
      sessions: {
        connect: async () => {
          throw new Error("unexpected connect boom");
        },
      },
      trace: h.trace,
      artifacts: { async storeScreenshot() { return { ref: "x", sha256: "0", bytes: 0 }; } },
      agent: {
        planner: new ScriptedPlanner(async () => "end"),
        perception: { primary: stubModels().perception.primary, fallback: stubModels().perception.fallback, timeoutMs: 5_000 },
        perceptionCacheVersion: "test",
        grounding: { primary: stubModels().decision.primary, fallback: stubModels().decision.fallback, timeoutMs: 5_000 },
        frameCache: { maxEntries: 4, ttlMs: 60_000 },
      },
    });
    await expect(failing.execute({ taskId: task.id, desktop: task.desktop, signal: new AbortController().signal })).rejects.toThrow(
      "unexpected connect boom",
    );
    expect((await statusOf(h, task.id))?.status).toBe("failed");
  });

  test("knowledge read and save errors do not crash the task", async () => {
    const h = harness();
    const task = await newTask(h, "wss://desk-k");
    const { decisionRoute, perceptionRoute } = await import("../support/agent-doubles.ts");
    const element = {
      id: "save",
      label: "Save",
      kind: "button" as const,
      value: { state: "not_applicable" as const },
      box: { x: 0, y: 0, w: 2, h: 2 },
      visible: true,
    };
    const execute = new ExecuteTask({
      repository: h.repository,
      clock,
      ids: counterIds(),
      ownership: new DesktopOwnership(clock),
      sessions: h.desks,
      trace: h.trace,
      artifacts: { async storeScreenshot() { return { ref: "x", sha256: "0", bytes: 0 }; } },
      executorTiming: { clickHoldMs: 0, repaintMs: 0, keyGapMs: 0 },
      agent: {
        planner: new ScriptedPlanner(async (_in, cycle) =>
          cycle === 1
            ? [{ name: "set_plan", args: { goal: "Save", completion_conditions: ["Save visible"] } }, { name: "click_control", args: { control: "Save" } }]
            : [{ name: "verify_result", args: {} }],
        ),
        perception: { primary: perceptionRoute([element]), fallback: perceptionRoute([element]), timeoutMs: 5_000 },
        perceptionCacheVersion: "test",
        grounding: { primary: decisionRoute({ level: "supported" }), fallback: decisionRoute({ level: "supported" }), timeoutMs: 5_000 },
        frameCache: { maxEntries: 4, ttlMs: 60_000 },
        learning: true,
        knowledge: {
          async forApp() {
            throw new Error("read failed");
          },
          async save() {
            throw new Error("save failed");
          },
        },
      },
    });
    await execute.execute({ taskId: task.id, desktop: task.desktop, signal: new AbortController().signal });
    await h.trace.flush(1_000);
    expect((await statusOf(h, task.id))?.status).toBe("done");
    const events = await h.traceRepository.forTask(task.id);
    expect(events.some((event) => event.kind === "knowledge_error")).toBe(true);
    expect(events.find((event) => event.kind === "model_call")?.payload).toMatchObject({
      role: "perception",
      outcome: "ok",
    });
    expect(events.find((event) => event.kind === "tool_invocation" && event.payload.tool === "click_control")?.payload).toMatchObject({
      tool: "click_control",
      status: "ok",
    });
    expect(events.find((event) => event.kind === "model_call")?.payload).toMatchObject({
      role: "perception",
      configured_model: "test/perception",
      served_by: "test/perception",
      prompt_version: "test.v1",
      prompt_tokens: 1,
      completion_tokens: 1,
      cost_usd: 0,
      latency_ms: 1,
      fallback_reason: null,
      question_id: null,
      outcome: "ok",
      failure: null,
    });
  });

  test("notes saved from a previous verified task are offered on the next task", async () => {
    const h = harness();
    const t1 = await newTask(h, "wss://desk-learn");
    const t2 = await newTask(h, "wss://desk-learn");
    const { decisionRoute, perceptionRoute } = await import("../support/agent-doubles.ts");
    const { SqliteKnowledgeRepository } = await import("../../src/adapters/outbound/sqlite/sqlite-knowledge-repository.ts");
    const knowledge = new SqliteKnowledgeRepository(h.database);
    const element = {
      id: "save",
      label: "Save",
      kind: "button" as const,
      value: { state: "not_applicable" as const },
      box: { x: 0, y: 0, w: 2, h: 2 },
      visible: true,
    };
    const seenPrompts: string[] = [];
    const execute = new ExecuteTask({
      repository: h.repository,
      clock,
      ids: counterIds(),
      ownership: new DesktopOwnership(clock),
      sessions: h.desks,
      trace: h.trace,
      artifacts: { async storeScreenshot() { return { ref: "x", sha256: "0", bytes: 0 }; } },
      executorTiming: { clickHoldMs: 0, repaintMs: 0, keyGapMs: 0 },
      agent: {
        planner: new ScriptedPlanner(async (input, cycle) => {
          seenPrompts.push(JSON.stringify(input.entries));
          return cycle === 1
            ? [{ name: "set_plan", args: { goal: "Save", completion_conditions: ["Save visible"] } }, { name: "click_control", args: { control: "Save" } }]
            : [{ name: "verify_result", args: {} }];
        }),
        perception: { primary: perceptionRoute([element]), fallback: perceptionRoute([element]), timeoutMs: 5_000 },
        perceptionCacheVersion: "test",
        grounding: { primary: decisionRoute({ level: "supported" }), fallback: decisionRoute({ level: "supported" }), timeoutMs: 5_000 },
        frameCache: { maxEntries: 4, ttlMs: 60_000 },
        learning: true,
        knowledge,
      },
    });
    await execute.execute({ taskId: t1.id, desktop: t1.desktop, signal: new AbortController().signal });
    await execute.execute({ taskId: t2.id, desktop: t2.desktop, signal: new AbortController().signal });
    await h.trace.flush(1_000);
    const t2Events = await h.traceRepository.forTask(t2.id);
    expect(t2Events.some((e) => e.kind === "knowledge_offered")).toBe(true);
    expect(seenPrompts.some((p) => p.includes("Previously verified"))).toBe(true);
  });

  test("tool seam caps progress at 30 entries and ExecuteTask dedups acted subjects in saved notes", async () => {
    const { fakeDesktop } = await import("../support/fake-desktop.ts");
    const { createTaskToolSet } = await import("../../src/application/tools/desktop-tools.ts");
    const { TaskRunState } = await import("../../src/application/tools/run-state.ts");
    const { GroundingService } = await import("../../src/application/grounding/grounding-service.ts");
    const { PerceiveScreen } = await import("../../src/application/perception/perceive-screen.ts");
    const { chooseElement, decisionRoute, perceptionRoute, TEST_ELEMENTS } = await import("../support/agent-doubles.ts");
    const { SqliteKnowledgeRepository } = await import("../../src/adapters/outbound/sqlite/sqlite-knowledge-repository.ts");
    const desk = fakeDesktop();
    const state = new TaskRunState();
    const decision = decisionRoute({ choose: chooseElement("save") });
    const tools = createTaskToolSet(
      {
        taskId: "t-cap",
        executor: desk.executor,
        perception: new PerceiveScreen({ primary: perceptionRoute(TEST_ELEMENTS), fallback: perceptionRoute(TEST_ELEMENTS), timeoutMs: 5_000 }),
        grounding: new GroundingService({ primary: decision, fallback: decision, timeoutMs: 5_000 }),
        state,
        clock: desk.clock,
        deadlineAt: new Date(desk.clock.now().getTime() + 60_000),
        signal: desk.controller.signal,
      },
      { now: () => desk.clock.now().getTime(), onInvocation: () => {} },
    );
    let callId = 0;
    const ctx = () => ({ invocationId: `inv-${++callId}`, signal: desk.controller.signal });
    for (let i = 1; i <= 35; i++) {
      tools.beginCycle();
      const count = i <= 5 ? 1 : i === 6 ? 2 : i === 35 ? 4 : 3;
      const conditions = Array.from({ length: count }, (_, k) => `cond-${i}-${k}`);
      await tools.invoke("set_plan", { goal: `goal-${i}`, completion_conditions: conditions }, ctx());
    }
    expect(state.progress).toHaveLength(30);
    expect(state.progress[0]?.message).toBe("plan recorded with 2 completion condition(s)");
    expect(state.progress[1]?.message).toBe("plan recorded with 3 completion condition(s)");
    expect(state.progress[29]?.message).toBe("plan recorded with 4 completion condition(s)");

    const h = harness();
    const task = await newTask(h, "wss://desk-dedup");
    const knowledge = new SqliteKnowledgeRepository(h.database);
    const exec = new ExecuteTask({
      repository: h.repository,
      clock,
      ids: counterIds(),
      ownership: new DesktopOwnership(clock),
      sessions: h.desks,
      trace: h.trace,
      artifacts: { async storeScreenshot() { return { ref: "x", sha256: "0", bytes: 0 }; } },
      executorTiming: { clickHoldMs: 0, repaintMs: 0, keyGapMs: 0 },
      agent: {
        planner: new ScriptedPlanner(async (_in, cycle) => {
          if (cycle === 1) return [{ name: "set_plan", args: { goal: "Save", completion_conditions: ["Saved"] } }, { name: "click_control", args: { control: "Guardar" } }];
          if (cycle === 2) return [{ name: "click_control", args: { control: "Guardar" } }];
          return [{ name: "verify_result", args: {} }];
        }),
        perception: { primary: perceptionRoute(TEST_ELEMENTS), fallback: perceptionRoute(TEST_ELEMENTS), timeoutMs: 5_000 },
        perceptionCacheVersion: "test",
        grounding: { primary: decisionRoute({ choose: chooseElement("save"), level: "supported" }), fallback: decisionRoute({ choose: chooseElement("save"), level: "supported" }), timeoutMs: 5_000 },
        frameCache: { maxEntries: 4, ttlMs: 60_000 },
        learning: true,
        knowledge,
      },
    });
    await exec.execute({ taskId: task.id, desktop: task.desktop, signal: new AbortController().signal });
    const { appKeyOf } = await import("../../src/application/knowledge/knowledge.ts");
    const saved = await knowledge.forApp(appKeyOf(task.desktop.url), 10);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.steps).toEqual(['clicked "Guardar"']);
  });

  test("records knowledge_error reason unknown for non-Error throw and active cancelled/expired trace payloads", async () => {
    const h = harness();
    const task = await newTask(h, "wss://desk-ke");
    const { decisionRoute, perceptionRoute } = await import("../support/agent-doubles.ts");
    const element = { id: "save", label: "Save", kind: "button" as const, value: { state: "not_applicable" as const }, box: { x: 0, y: 0, w: 2, h: 2 }, visible: true };
    const exec = new ExecuteTask({
      repository: h.repository,
      clock,
      ids: counterIds(),
      ownership: new DesktopOwnership(clock),
      sessions: h.desks,
      trace: h.trace,
      artifacts: { async storeScreenshot() { return { ref: "x", sha256: "0", bytes: 0 }; } },
      executorTiming: { clickHoldMs: 0, repaintMs: 0, keyGapMs: 0 },
      agent: {
        planner: new ScriptedPlanner(async (_in, cycle) =>
          cycle === 1
            ? [{ name: "set_plan", args: { goal: "Save", completion_conditions: ["Save visible"] } }, { name: "click_control", args: { control: "Save" } }]
            : [{ name: "verify_result", args: {} }],
        ),
        perception: { primary: perceptionRoute([element]), fallback: perceptionRoute([element]), timeoutMs: 5_000 },
        perceptionCacheVersion: "test",
        grounding: { primary: decisionRoute({ level: "supported" }), fallback: decisionRoute({ level: "supported" }), timeoutMs: 5_000 },
        frameCache: { maxEntries: 4, ttlMs: 60_000 },
        learning: true,
        knowledge: {
          async forApp() { return []; },
          async save() { throw "string-failure"; },
        },
      },
    });
    await exec.execute({ taskId: task.id, desktop: task.desktop, signal: new AbortController().signal });
    await h.trace.flush(1_000);
    const events = await h.traceRepository.forTask(task.id);
    expect(events.find((e) => e.kind === "knowledge_error")?.payload).toEqual({ reason: "unknown" });

    const cancelTask = await newTask(h, "wss://hang-desk", 5_000);
    const ctrl = new AbortController();
    const running = h.execute.execute({ taskId: cancelTask.id, desktop: cancelTask.desktop, signal: ctrl.signal });
    await sleep(15);
    ctrl.abort();
    await running;
    await h.trace.flush(1_000);
    const cancelEvents = await h.traceRepository.forTask(cancelTask.id);
    expect(cancelEvents.find((e) => e.kind === "cancelled")?.payload).toEqual({ while: "active" });

    const queuedExpiry = await newTask(h, "wss://desk-exp", 60);
    const holder = await startHolder(h, "wss://desk-exp");
    await h.execute.execute({ taskId: queuedExpiry.id, desktop: queuedExpiry.desktop, signal: new AbortController().signal });
    await h.trace.flush(1_000);
    const expEvents = await h.traceRepository.forTask(queuedExpiry.id);
    expect(expEvents.find((e) => e.kind === "desktop_expired")).toBeDefined();
    expect(expEvents.find((e) => e.kind === "deadline_reached")?.payload).toEqual({ while: "queued" });
    holder.controller.abort();
    await holder.done;
  });
});
