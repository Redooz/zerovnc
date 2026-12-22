import { z } from "zod";
import { ModelCallError } from "../../../application/ports/model-call-error.ts";
import type { PerceptionDraft } from "../../../application/ports/perception-model.ts";
import { ELEMENT_KINDS, observationIssues, type ElementRelation, type ObservedElement } from "../../../domain/perception/observation.ts";
import { stripJsonFence } from "./json-text.ts";

const BoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
});

const ValueSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("text"), text: z.string() }),
  z.object({ state: z.literal("empty") }),
  z.object({ state: z.literal("not_applicable") }),
  z.object({ state: z.literal("unknown") }),
]);

const ElementSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(ELEMENT_KINDS),
  value: ValueSchema,
  box: BoxSchema,
  visible: z.boolean(),
  disabled: z.boolean().optional(),
});

const RelationSchema = z.object({
  kind: z.enum(["labels", "header_of"]),
  from: z.string(),
  to: z.string(),
});

const EnvelopeSchema = z.object({
  elements: z.array(z.unknown()),
  relations: z.array(z.unknown()).optional().default([]),
});

const MAX_REJECTION_NOTES = 10;

export interface ScreenSize {
  readonly width: number;
  readonly height: number;
}

export function expandCompactElement(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const e = raw as Record<string, unknown>;
  if (!("k" in e) && !("b" in e)) return raw;
  if ("kind" in e || "box" in e) return raw;
  const b = e.b;
  const box = Array.isArray(b) && b.length === 4 ? { x: b[0], y: b[1], w: b[2], h: b[3] } : undefined;
  let value: unknown = { state: "not_applicable" };
  if (typeof e.v === "string") value = { state: "text", text: e.v };
  else if (e.s === "empty" || e.s === "unknown") value = { state: e.s };
  else if (e.v !== undefined || e.s !== undefined) value = { state: "invalid" };
  return {
    id: e.i,
    label: e.l ?? "",
    kind: e.k,
    value,
    box,
    visible: e.h === 1 || e.h === true ? false : true,
    ...(e.d === 1 || e.d === true ? { disabled: true } : {}),
  };
}

export function mapPerceptionReply(text: string, screen: ScreenSize): PerceptionDraft {
  const { elementsRaw, relationsRaw } = parseAndExpandEnvelope(text);
  const { elements, rejectedElements, rejections } = validateAndRepairElements(elementsRaw, screen);
  const relations = filterValidRelations(relationsRaw, elements);
  return { elements, relations, rejectedElements, rejections };
}

function parseAndExpandEnvelope(text: string): {
  readonly elementsRaw: readonly unknown[];
  readonly relationsRaw: readonly unknown[];
} {
  const parsed = parseJson(text);
  const envelope = EnvelopeSchema.safeParse(parsed);
  if (!envelope.success) throw new ModelCallError("malformed", "perception reply has no elements list");
  return {
    elementsRaw: envelope.data.elements.map(expandCompactElement),
    relationsRaw: (envelope.data.relations ?? []).map(expandCompactRelation),
  };
}

function validateAndRepairElements(
  elementsRaw: readonly unknown[],
  screen: ScreenSize,
): {
  readonly elements: ObservedElement[];
  readonly rejectedElements: number;
  readonly rejections: string[];
} {
  const idCounts = new Map<string, number>();
  for (const raw of elementsRaw) {
    const id = readId(raw);
    if (id !== null) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  }

  const elements: ObservedElement[] = [];
  const rejections: string[] = [];
  let rejectedElements = 0;
  const reject = (who: string, why: string): void => {
    rejectedElements += 1;
    if (rejections.length < MAX_REJECTION_NOTES) rejections.push(`${who}: ${why}`);
  };

  for (const raw of elementsRaw) {
    let result = ElementSchema.safeParse(raw);
    if (!result.success && result.error.issues.every((issue) => issue.path[0] === "value") && typeof raw === "object" && raw !== null) {
      const repaired = ElementSchema.safeParse({ ...(raw as Record<string, unknown>), value: { state: "unknown" } });
      if (repaired.success) {
        result = repaired;
        if (rejections.length < MAX_REJECTION_NOTES) rejections.push(`${repaired.data.id}: value repaired to unknown (invalid value state)`);
      }
    }
    if (!result.success) {
      const issue = result.error.issues[0];
      reject(readId(raw) ?? "(no id)", `schema ${issue?.path.join(".") ?? ""} ${issue?.message ?? ""}`.trim());
      continue;
    }
    const { disabled, ...rest } = result.data;
    const element: ObservedElement = disabled === true ? { ...rest, disabled: true } : rest;
    if ((idCounts.get(element.id) ?? 0) > 1) {
      reject(element.id, "duplicate id");
      continue;
    }
    const issues = observationIssues({
      id: "probe",
      width: screen.width,
      height: screen.height,
      frameRevision: 0,
      elements: [element],
      relations: [],
    });
    if (issues.length > 0) {
      reject(element.id, issues.join("; "));
      continue;
    }
    elements.push(element);
  }

  return { elements, rejectedElements, rejections };
}

function filterValidRelations(
  relationsRaw: readonly unknown[],
  elements: readonly ObservedElement[],
): ElementRelation[] {
  const kept = new Set(elements.map((element) => element.id));
  const relations: ElementRelation[] = [];
  for (const raw of relationsRaw) {
    const result = RelationSchema.safeParse(raw);
    if (result.success && result.data.from !== result.data.to && kept.has(result.data.from) && kept.has(result.data.to)) {
      relations.push(result.data);
    }
  }
  return relations;
}

function readId(raw: unknown): string | null {
  return typeof raw === "object" && raw !== null && typeof (raw as { id?: unknown }).id === "string"
    ? (raw as { id: string }).id
    : null;
}

function expandCompactRelation(raw: unknown): unknown {
  return Array.isArray(raw) && raw.length === 3 ? { kind: raw[0], from: raw[1], to: raw[2] } : raw;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(stripJsonFence(text));
  } catch {
    throw new ModelCallError("malformed", "perception reply is not JSON");
  }
}
