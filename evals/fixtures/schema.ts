import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export const LocaleSchema = z.enum(["es_ES", "en_US"]);
export const LevelSchema = z.enum(["easy", "medium", "hard"]);
export const SplitSchema = z.enum(["development", "held_out"]);
export const TaskTypeSchema = z.enum(["mutation", "query", "refusal"]);

const NonEmptyTrimmedStringSchema = z.string().trim().min(1);

export const ExpectedChangeSchema = z
  .object({
    entity: NonEmptyTrimmedStringSchema,
    id: NonEmptyTrimmedStringSchema,
    field: NonEmptyTrimmedStringSchema,
    action: z.enum(["create", "update", "cancel", "delete", "export"]),
    value: z.unknown(),
  })
  .strict();

export const AllowlistEntrySchema = z
  .object({
    entity: NonEmptyTrimmedStringSchema,
    id: NonEmptyTrimmedStringSchema.optional(),
    field: NonEmptyTrimmedStringSchema.optional(),
  })
  .strict();

export const PracticeFixtureSchema = z
  .object({
    id: NonEmptyTrimmedStringSchema,
    app: NonEmptyTrimmedStringSchema,
    locale: LocaleSchema,
    level: LevelSchema,
    split: SplitSchema,
    task_type: TaskTypeSchema,
    instruction: NonEmptyTrimmedStringSchema,
    expected_status: z.enum(["done", "failed"]),
    expected_answer: z.union([z.string(), z.number()]).transform(String).optional(),
    reason_keys: z.array(z.string()).default([]),
    expected_diff: z.array(ExpectedChangeSchema),
    allowlist: z.array(AllowlistEntrySchema).default([]),
  })
  .strict();

export type PracticeFixture = z.infer<typeof PracticeFixtureSchema>;

export interface Segment {
  readonly app: string;
  readonly locale: z.infer<typeof LocaleSchema>;
  readonly level: z.infer<typeof LevelSchema>;
  readonly split: z.infer<typeof SplitSchema>;
  readonly task_type: z.infer<typeof TaskTypeSchema>;
}

export interface LoadedFixture {
  readonly fixture: PracticeFixture;
  readonly raw: unknown;
  readonly file: string;
}

export interface DesktopAccess {
  readonly url: string;
  readonly password: string;
}

export interface AgentSubmission {
  readonly instruction: string;
  readonly desktop: DesktopAccess;
}

export function extractSegment(fixture: PracticeFixture): Segment {
  return {
    app: fixture.app,
    locale: fixture.locale,
    level: fixture.level,
    split: fixture.split,
    task_type: fixture.task_type,
  };
}

export function toAgentSubmission(fixture: PracticeFixture, desktop: DesktopAccess): AgentSubmission {
  return {
    instruction: fixture.instruction,
    desktop: { url: desktop.url, password: desktop.password },
  };
}

export async function loadPracticeFixtures(dir: string): Promise<LoadedFixture[]> {
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  if (files.length === 0) {
    throw new Error(`No practice fixtures found in ${dir}`);
  }
  const loaded: LoadedFixture[] = [];
  const seenIds = new Set<string>();
  for (const file of files) {
    const content = await readFile(join(dir, file), "utf8");
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch (err) {
      throw new Error(`Invalid JSON in fixture ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const parsed = PracticeFixtureSchema.safeParse(raw);
    if (!parsed.success) {
      const details = parsed.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; ");
      throw new Error(`Invalid fixture ${file}: ${details}`);
    }
    if (seenIds.has(parsed.data.id)) {
      throw new Error(`Duplicate fixture id "${parsed.data.id}" in ${file}`);
    }
    seenIds.add(parsed.data.id);
    loaded.push({ fixture: parsed.data, raw, file });
  }
  return loaded;
}
