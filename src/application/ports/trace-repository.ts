import type { TraceEvent } from "../../domain/execution/types.ts";
import type { TaskId } from "../../domain/tasks/task.ts";

export interface TraceRepository {
  append(events: readonly TraceEvent[]): Promise<void>;
  forTask(taskId: TaskId): Promise<readonly TraceEvent[]>;
}
