import { z } from "zod";

export const DesktopAccessSchema = z.object({
  url: z
    .url()
    .refine((value) => value.startsWith("ws://") || value.startsWith("wss://"), {
      message: "must be a ws:// or wss:// URL",
    }),
  password: z.string().min(1),
});

export const TaskSubmissionSchema = z.object({
  tarea: z.string().trim().min(1).max(4_000),
  escritorio: DesktopAccessSchema,
});

export type DesktopAccess = z.infer<typeof DesktopAccessSchema>;
export type TaskSubmission = z.infer<typeof TaskSubmissionSchema>;

export interface TaskStatusReport {
  readonly estado: "en_curso" | "terminada" | "fallida";
  readonly resumen: string;
}
