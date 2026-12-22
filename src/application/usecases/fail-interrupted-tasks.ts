import { finishTask } from "../../domain/tasks/task.ts";
import type { Clock } from "../ports/clock.ts";
import type { TaskRepository } from "../ports/task-repository.ts";

export const INTERRUPTED_BY_RESTART_SUMMARY =
  "Task interrupted by a service restart; it was not completed.";

export class FailInterruptedTasks {
  constructor(
    private readonly deps: {
      readonly repository: TaskRepository;
      readonly clock: Clock;
    },
  ) {}

  async execute(): Promise<number> {
    const pending = await this.deps.repository.findInProgress();
    for (const task of pending) {
      const failed = finishTask(task, "failed", INTERRUPTED_BY_RESTART_SUMMARY, this.deps.clock.now());
      await this.deps.repository.save(failed);
    }
    return pending.length;
  }
}
