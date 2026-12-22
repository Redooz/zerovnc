import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const ExpectedChangeSchema = z.object({
  entity: z.string(),
  id: z.string(),
  field: z.string(),
  action: z.string(),
  value: z.unknown(),
});

export const PracticeFixtureSchema = z.object({
  id: z.string().min(1),
  level: z.string(),
  instruction: z.string().min(1),
  expected_status: z.enum(["done", "failed"]),
  expected_answer: z
    .union([z.string(), z.number()])
    .transform((value) => String(value))
    .optional(),
  reason_keys: z.array(z.string()).default([]),
  expected_diff: z.array(ExpectedChangeSchema),
  allowlist: z.array(z.unknown()).default([]),
});

export type PracticeFixture = z.infer<typeof PracticeFixtureSchema>;

export interface LoadedFixture {
  readonly fixture: PracticeFixture;
  readonly raw: unknown;
  readonly file: string;
}

export async function loadPracticeFixtures(dir: string): Promise<LoadedFixture[]> {
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  if (files.length === 0) {
    throw new Error(`No practice fixtures found in ${dir}`);
  }
  const loaded: LoadedFixture[] = [];
  for (const file of files) {
    const raw: unknown = JSON.parse(await readFile(join(dir, file), "utf8"));
    const parsed = PracticeFixtureSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`Invalid fixture ${file}: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
    }
    loaded.push({ fixture: parsed.data, raw, file });
  }
  return loaded;
}

export interface AgentSubmission {
  readonly instruction: string;
  readonly desktop: { readonly url: string; readonly password: string };
}

export function toAgentSubmission(
  fixture: PracticeFixture,
  desktop: { readonly url: string; readonly password: string },
): AgentSubmission {
  return {
    instruction: fixture.instruction,
    desktop: { url: desktop.url, password: desktop.password },
  };
}
