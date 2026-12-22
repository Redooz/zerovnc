import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openDatabase, migrate } from "../../src/adapters/outbound/sqlite/database.ts";
import { MIGRATIONS } from "../../src/adapters/outbound/sqlite/migrations.ts";
import { SqliteTaskRepository } from "../../src/adapters/outbound/sqlite/sqlite-task-repository.ts";
import { rowToTask, TaskRowMappingError, type TaskRow } from "../../src/adapters/outbound/sqlite/task-row-mapper.ts";
import { createTask, finishTask, InvalidTaskTransitionError } from "../../src/domain/tasks/task.ts";

const NOW = new Date("2026-10-10T12:00:00.000Z");
const dirs: string[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "zerovnc-db-"));
  dirs.push(dir);
  return join(dir, "nested", "agent.sqlite");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("SqliteTaskRepository", () => {
  test("round-trips a task and its terminal state", async () => {
    const db = openDatabase(tempDbPath());
    const repo = new SqliteTaskRepository(db);
    const task = createTask({ id: "a", instruction: "Haz algo", now: NOW, timeoutMs: 1000 });
    await repo.save(task);
    expect((await repo.findById("a"))?.status).toBe("in_progress");
    await repo.save(finishTask(task, "done", "hecho", NOW));
    const stored = await repo.findById("a");
    expect(stored?.status).toBe("done");
    expect(stored?.summary).toBe("hecho");
    expect(stored?.instruction).toBe("Haz algo");
    expect(await repo.findById("missing")).toBeNull();
    db.close();
  });

  test("refuses to overwrite a terminal task", async () => {
    const db = openDatabase(":memory:");
    const repo = new SqliteTaskRepository(db);
    const task = createTask({ id: "b", instruction: "x", now: NOW, timeoutMs: 1000 });
    await repo.save(finishTask(task, "failed", "motivo", NOW));
    await expect(repo.save(finishTask(task, "done", "otro", NOW))).rejects.toBeInstanceOf(
      InvalidTaskTransitionError,
    );
    expect((await repo.findById("b"))?.summary).toBe("motivo");
    db.close();
  });

  test("lists only tasks still in progress", async () => {
    const db = openDatabase(":memory:");
    const repo = new SqliteTaskRepository(db);
    const running = createTask({ id: "r", instruction: "x", now: NOW, timeoutMs: 1000 });
    const finished = finishTask(createTask({ id: "f", instruction: "x", now: NOW, timeoutMs: 1000 }), "done", "ok", NOW);
    await repo.save(running);
    await repo.save(finished);
    expect((await repo.findInProgress()).map((t) => t.id)).toEqual(["r"]);
    db.close();
  });

  test("migrations are applied once", () => {
    const db = openDatabase(":memory:");
    expect(migrate(db)).toBe(0);
    const rows = db.query<{ version: number }, []>("SELECT version FROM schema_migrations").all();
    expect(rows.map((row) => row.version)).toEqual(MIGRATIONS.map((migration) => migration.version));
    db.close();
  });

  test("the database rejects unknown statuses at the storage layer", () => {
    const db = openDatabase(":memory:");
    expect(() =>
      db.exec(
        "INSERT INTO tasks (id, instruction, status, summary, created_at, updated_at, deadline_at) VALUES ('x','y','bogus','','','','')",
      ),
    ).toThrow();
    expect(() =>
      db.exec(
        "INSERT INTO tasks (id, instruction, status, summary, created_at, updated_at, deadline_at) VALUES ('x','y','en_curso','','','','')",
      ),
    ).toThrow();
    db.close();
  });

  test("upgrades an existing v1-v3 database to English task statuses without losing related rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zerovnc-db-"));
    dirs.push(dir);
    const path = join(dir, "agent.sqlite");
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec(`
      CREATE TABLE schema_migrations (
        version    INTEGER PRIMARY KEY NOT NULL,
        name       TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    for (const migration of MIGRATIONS.slice(0, 3)) {
      legacy.exec(migration.sql);
      legacy
        .query("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, NOW.toISOString());
    }
    const iso = NOW.toISOString();
    const insert = legacy.query(
      "INSERT INTO tasks (id, instruction, status, summary, created_at, updated_at, finished_at, deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("old-running", "r", "en_curso", "", iso, iso, null, iso);
    insert.run("old-done", "d", "terminada", "ok", iso, iso, iso, iso);
    insert.run("old-failed", "f", "fallida", "err", iso, iso, iso, iso);
    legacy
      .query("INSERT INTO trace_events (task_id, span_id, parent_span_id, kind, at, payload) VALUES (?, ?, ?, ?, ?, ?)")
      .run("old-done", "s1", null, "task_started", iso, "{}");
    legacy
      .query("INSERT INTO knowledge_notes (app_key, screen_key, steps, task_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run("app", "scr", "[]", "old-done", iso);
    legacy.close();

    const upgraded = openDatabase(path);
    try {
      const repo = new SqliteTaskRepository(upgraded);
      expect((await repo.findById("old-running"))?.status).toBe("in_progress");
      expect((await repo.findById("old-done"))?.status).toBe("done");
      expect((await repo.findById("old-failed"))?.status).toBe("failed");
      expect((await repo.findInProgress()).map((t) => t.id)).toEqual(["old-running"]);
      await repo.save(createTask({ id: "new-task", instruction: "n", now: NOW, timeoutMs: 1000 }));
      expect((await repo.findById("new-task"))?.status).toBe("in_progress");
      expect(upgraded.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM trace_events").get()?.n).toBe(1);
      expect(upgraded.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM knowledge_notes").get()?.n).toBe(1);
    } finally {
      upgraded.close();
    }
  });
});

describe("task row mapper", () => {
  test("rejects a stored status outside the vocabulary", () => {
    const row: TaskRow = {
      id: "c",
      instruction: "x",
      status: "archivada",
      summary: "",
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      finished_at: null,
      deadline_at: NOW.toISOString(),
    };
    expect(() => rowToTask(row)).toThrow(TaskRowMappingError);
  });

  test("survives a reopen of the same file (restart)", async () => {
    const path = tempDbPath();
    const first = openDatabase(path);
    await new SqliteTaskRepository(first).save(
      finishTask(createTask({ id: "p", instruction: "x", now: NOW, timeoutMs: 1000 }), "done", "persistido", NOW),
    );
    first.close();
    const second = new Database(path, { strict: true });
    const stored = await new SqliteTaskRepository(second).findById("p");
    expect(stored?.summary).toBe("persistido");
    second.close();
  });
});
