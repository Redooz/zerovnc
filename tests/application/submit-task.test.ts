import { describe, expect, test } from "bun:test";
import { openDatabase } from "../../src/adapters/outbound/sqlite/database.ts";
import { SqliteTaskRepository } from "../../src/adapters/outbound/sqlite/sqlite-task-repository.ts";
import { SubmitTask } from "../../src/application/usecases/submit-task.ts";

describe("SubmitTask", () => {
  test("persists a failed task when scheduling throws", async () => {
    const db = openDatabase(":memory:");
    try {
      const repository = new SqliteTaskRepository(db);
      const clock = { now: () => new Date("2026-10-10T12:00:00.000Z") };
      const submitTask = new SubmitTask({
        repository,
        scheduler: {
          schedule() {
            throw new Error("queue full");
          },
          async stop() {},
        },
        clock,
        ids: { next: () => "t-rollback" },
        timeoutMs: 60_000,
      });

      await expect(
        submitTask.execute({
          instruction: "Register client",
          desktop: { url: "wss://desk.example/websockify", password: "secret" },
        }),
      ).rejects.toThrow("queue full");

      const stored = await repository.findById("t-rollback");
      expect(stored?.status).toBe("failed");
      expect(stored?.summary).toBe("The task could not be started by the agent.");
    } finally {
      db.close();
    }
  });
});
