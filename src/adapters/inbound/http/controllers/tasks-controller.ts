import { z } from "zod";
import { DesktopAccessSchema } from "../../../../domain/tasks/contracts.ts";
import type { TaskRepository } from "../../../../application/ports/task-repository.ts";
import { TaskNotFoundError } from "../../../../application/usecases/errors.ts";
import type { SubmitTask } from "../../../../application/usecases/submit-task.ts";
import { errorJson, json } from "../http-responses.ts";

const MAX_BODY_BYTES = 64 * 1024;

export const CreateTaskBodySchema = z.object({
  instruction: z.string().trim().min(1).max(4_000),
  desktop: DesktopAccessSchema,
});

export async function createTaskController(request: Request, submitTask: SubmitTask): Promise<Response> {
  const raw = await readBodyLimited(request);
  if (raw === null) return errorJson(413, "request body too large");

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return errorJson(400, "body must be valid JSON");
  }

  const parsed = CreateTaskBodySchema.safeParse(parsedJson);
  if (!parsed.success) {
    return errorJson(400, `invalid request: ${invalidFields(parsed.error)}`);
  }

  try {
    const taskId = await submitTask.execute({
      instruction: parsed.data.instruction,
      desktop: parsed.data.desktop,
    });
    return json({ task_id: taskId }, 202);
  } catch {
    return errorJson(503, "agent is not accepting tasks");
  }
}

export async function getTaskController(taskId: string, tasks: TaskRepository): Promise<Response> {
  const task = await tasks.findById(taskId);
  if (task === null) {
    throw new TaskNotFoundError(taskId);
  }
  return json({ status: task.status, summary: task.summary });
}

async function readBodyLimited(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return null;
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return null;
  return text;
}

function invalidFields(error: z.ZodError): string {
  return error.issues.map((issue) => issue.path.join(".") || "(root)").join(", ");
}
