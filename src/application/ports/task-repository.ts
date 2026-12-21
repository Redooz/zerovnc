import type { Task, TaskId } from "../../domain/tasks/task.ts";

export interface TaskRepository {
  save(task: Task): Promise<void>;
  findById(id: TaskId): Promise<Task | null>;
  findInProgress(): Promise<readonly Task[]>;
}
