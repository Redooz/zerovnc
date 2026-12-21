import type { TaskId } from "../../domain/tasks/task.ts";

export interface KnowledgeNote {
  readonly appKey: string;
  readonly screenKey: string;
  readonly steps: readonly string[];
  readonly createdAt: Date;
}

export interface SaveNoteInput {
  readonly appKey: string;
  readonly screenKey: string;
  readonly steps: readonly string[];
  readonly taskId: TaskId;
}

export interface KnowledgeRepository {
  save(input: SaveNoteInput): Promise<void>;
  forApp(appKey: string, limit: number): Promise<readonly KnowledgeNote[]>;
}