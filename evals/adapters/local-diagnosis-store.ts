import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { TaxonomyReport, TraceBundle } from "../diagnosis/types.ts";
import type { LabelSnapshot } from "../ports.ts";

const NonEmptyString = z.string().trim().min(1);

const HumanLabelRecordSchema = z
  .object({
    id: NonEmptyString,
    traceId: NonEmptyString,
    taskId: NonEmptyString.optional(),
    annotatorId: NonEmptyString,
    openCode: z.string().optional(),
    failureMode: z.string().optional(),
    gulf: z.enum(["comprehension", "specification", "generalization"]).optional(),
    label: z.union([z.string(), z.number(), z.boolean()]).optional(),
    createdAt: NonEmptyString.refine((value) => Number.isFinite(Date.parse(value)), {
      message: "createdAt must be a valid timestamp",
    }),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const LabelSnapshotSchema = z
  .object({
    source: NonEmptyString,
    pulledAt: NonEmptyString.refine((value) => Number.isFinite(Date.parse(value)), {
      message: "pulledAt must be a valid timestamp",
    }),
    labels: z.array(HumanLabelRecordSchema),
  })
  .strict();

function sanitizeFileSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

export async function writeTraceBundle(dir: string, bundle: TraceBundle): Promise<string> {
  const filename = `${sanitizeFileSegment(bundle.evalRunId)}-${sanitizeFileSegment(bundle.fixtureId)}-t${bundle.trialIndex}.json`;
  const filePath = join(dir, filename);
  await writeJsonFile(filePath, bundle);
  return filePath;
}

export async function writeLabelSnapshot(filePath: string, snapshot: LabelSnapshot): Promise<void> {
  await writeJsonFile(filePath, snapshot);
}

export async function readLabelSnapshot(filePath: string): Promise<LabelSnapshot> {
  const content = await readFile(filePath, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    throw new Error(`Invalid JSON in label snapshot "${filePath}"`);
  }
  const parsed = LabelSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ");
    throw new Error(`Invalid label snapshot "${filePath}": ${details}`);
  }
  return parsed.data;
}

export async function writeTaxonomyReport(filePath: string, report: TaxonomyReport): Promise<void> {
  await writeJsonFile(filePath, report);
}
