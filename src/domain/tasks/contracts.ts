import { z } from "zod";

export const DesktopAccessSchema = z.object({
  url: z
    .url()
    .refine((value) => value.startsWith("ws://") || value.startsWith("wss://"), {
      message: "must be a ws:// or wss:// URL",
    }),
  password: z.string().min(1),
});

export type DesktopAccess = z.infer<typeof DesktopAccessSchema>;
