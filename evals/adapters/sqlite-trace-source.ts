import { Database } from "bun:sqlite";
import type { TraceEvent, TraceEventKind } from "../../src/domain/execution/types.ts";
import type { TaskId } from "../../src/domain/tasks/task.ts";
import type { TraceSource } from "../ports.ts";

interface SqliteTraceRow {
  readonly task_id: string;
  readonly span_id: string;
  readonly parent_span_id: string | null;
  readonly kind: string;
  readonly at: string;
  readonly payload: string;
}

const SELECT_BY_TASK_ID_SQL =
  "SELECT task_id, span_id, parent_span_id, kind, at, payload FROM trace_events WHERE task_id = ? ORDER BY seq";

function parsePayloadObject(raw: string, row: SqliteTraceRow): Readonly<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Invalid JSON payload in trace_events for task "${row.task_id}" span "${row.span_id}"`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `Expected JSON object payload in trace_events for task "${row.task_id}" span "${row.span_id}"`,
    );
  }
  return parsed as Record<string, unknown>;
}

function parseTimestamp(raw: string, row: SqliteTraceRow): Date {
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) {
    throw new Error(
      `Invalid timestamp "${raw}" in trace_events for task "${row.task_id}" span "${row.span_id}"`,
    );
  }
  return date;
}

export class SqliteTraceSource implements TraceSource {
  private readonly db: Database;
  private readonly ownsDb: boolean;

  constructor(source: string | Database) {
    if (typeof source === "string") {
      this.db = new Database(source, { readonly: true });
      this.ownsDb = true;
    } else {
      this.db = source;
      this.ownsDb = false;
    }
  }

  async readByTaskId(taskId: string): Promise<readonly TraceEvent[]> {
    const rows = this.db.query<SqliteTraceRow, [string]>(SELECT_BY_TASK_ID_SQL).all(taskId);
    return rows.map((row): TraceEvent => ({
      taskId: row.task_id as TaskId,
      spanId: row.span_id,
      parentSpanId: row.parent_span_id,
      kind: row.kind as TraceEventKind,
      at: parseTimestamp(row.at, row),
      payload: parsePayloadObject(row.payload, row),
    }));
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
