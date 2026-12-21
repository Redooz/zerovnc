import type { Screenshot } from "../../domain/desktop/screenshot.ts";
import type { TaskId } from "../../domain/tasks/task.ts";

export interface ArtifactRef {
  readonly ref: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ArtifactStore {
  storeScreenshot(input: { readonly taskId: TaskId; readonly screenshot: Screenshot }): Promise<ArtifactRef>;
}
