import { describe, expect, test } from "bun:test";
import {
  createTask,
  finishTask,
  InvalidTaskTransitionError,
  isPastDeadline,
  TaskDomainError,
} from "../../src/domain/tasks/task.ts";
import { DesktopAccessSchema } from "../../src/domain/tasks/contracts.ts";

const NOW = new Date("2026-10-10T12:00:00.000Z");

function newTask() {
  return createTask({ id: "t-1", instruction: "  Registra al cliente X  ", now: NOW, timeoutMs: 300_000 });
}

describe("task entity", () => {
  test("starts in_progress with trimmed instruction and a deadline", () => {
    const task = newTask();
    expect(task.status).toBe("in_progress");
    expect(task.instruction).toBe("Registra al cliente X");
    expect(task.summary).toBe("");
    expect(task.deadlineAt.toISOString()).toBe("2026-10-10T12:05:00.000Z");
  });

  test("rejects empty id, empty instruction, and bad timeout", () => {
    expect(() => createTask({ id: " ", instruction: "x", now: NOW, timeoutMs: 1 })).toThrow(TaskDomainError);
    expect(() => createTask({ id: "a", instruction: "   ", now: NOW, timeoutMs: 1 })).toThrow(TaskDomainError);
    expect(() => createTask({ id: "a", instruction: "x", now: NOW, timeoutMs: 0 })).toThrow(TaskDomainError);
  });

  test("in_progress moves to done or failed with a summary", () => {
    const later = new Date(NOW.getTime() + 1000);
    const done = finishTask(newTask(), "done", " listo ", later);
    expect(done.status).toBe("done");
    expect(done.summary).toBe("listo");
    expect(done.finishedAt?.getTime()).toBe(later.getTime());
    const failed = finishTask(newTask(), "failed", "motivo", later);
    expect(failed.status).toBe("failed");
  });

  test("refuses any transition out of a terminal state", () => {
    const done = finishTask(newTask(), "done", "ok", NOW);
    expect(() => finishTask(done, "failed", "cambio", NOW)).toThrow(InvalidTaskTransitionError);
    expect(() => finishTask(done, "done", "otra vez", NOW)).toThrow(InvalidTaskTransitionError);
    const failed = finishTask(newTask(), "failed", "motivo", NOW);
    expect(() => finishTask(failed, "done", "ok", NOW)).toThrow(InvalidTaskTransitionError);
  });

  test("a finished task needs a non-empty summary", () => {
    expect(() => finishTask(newTask(), "done", "  ", NOW)).toThrow(TaskDomainError);
  });

  test("deadline is inclusive at the limit", () => {
    const task = newTask();
    expect(isPastDeadline(task, new Date(NOW.getTime() + 299_999))).toBe(false);
    expect(isPastDeadline(task, new Date(NOW.getTime() + 300_000))).toBe(true);
  });
});

describe("desktop access contract", () => {
  const valid = { url: "wss://escritorio.example/websockify", password: "secreto" };

  test("accepts a valid websocket desktop access object", () => {
    expect(DesktopAccessSchema.safeParse(valid).success).toBe(true);
  });

  test("rejects non-websocket desktop URLs and empty passwords", () => {
    expect(DesktopAccessSchema.safeParse({ ...valid, url: "https://x.example" }).success).toBe(false);
    expect(DesktopAccessSchema.safeParse({ url: valid.url, password: "" }).success).toBe(false);
    expect(DesktopAccessSchema.safeParse({}).success).toBe(false);
  });
});
