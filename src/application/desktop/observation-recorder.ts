import { DesktopError } from "../../domain/desktop/errors.ts";
import type { Screenshot } from "../../domain/desktop/screenshot.ts";
import type { TaskId } from "../../domain/tasks/task.ts";
import type { ArtifactStore } from "../ports/artifact-store.ts";
import type { TraceRecorder } from "../trace/trace-recorder.ts";

export const ARTIFACT_TIMEOUT_MS = 5_000;

export interface ExecutorTrace {
  readonly taskId: TaskId;
  readonly recorder: TraceRecorder;
  readonly artifacts?: ArtifactStore;
  readonly parentSpanId?: string | null;
}

export async function recordCapturedObservation(
  trace: ExecutorTrace | undefined,
  shot: Screenshot,
  artifactTimeoutMs: number = ARTIFACT_TIMEOUT_MS,
): Promise<void> {
  if (!trace) return;
  let artifact: { ref: string; sha256: string; bytes: number } | null = null;
  if (trace.artifacts) {
    try {
      artifact = await withTimeout(
        trace.artifacts.storeScreenshot({ taskId: trace.taskId, screenshot: shot }),
        artifactTimeoutMs,
      );
    } catch {
      trace.recorder.record({
        taskId: trace.taskId,
        kind: "error",
        payload: { reason: "screenshot artifact not stored", observation_id: shot.observationId },
        parentSpanId: trace.parentSpanId ?? null,
      });
    }
  }
  trace.recorder.record({
    taskId: trace.taskId,
    kind: "observation",
    payload: {
      observation_id: shot.observationId,
      frame_revision: shot.frameRevision,
      width: shot.width,
      height: shot.height,
      artifact_ref: artifact?.ref ?? null,
      artifact_sha256: artifact?.sha256 ?? null,
    },
    parentSpanId: trace.parentSpanId ?? null,
  });
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DesktopError("timeout", "artifact store timed out")), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
