import type { DesktopAccess } from "../../domain/tasks/contracts.ts";
import type { TaskId } from "../../domain/tasks/task.ts";

export interface ScheduledTask {
  readonly taskId: TaskId;
  readonly desktop: DesktopAccess;
}

export interface TaskScheduler {
  schedule(job: ScheduledTask): void;
  stop(): Promise<void>;
}
