import { createHash } from "node:crypto";
import type { KnowledgeNote } from "../ports/knowledge-repository.ts";
import type { Observation } from "../../domain/perception/observation.ts";

export function appKeyOf(desktopUrl: string): string {
  return createHash("sha256").update("app|").update(desktopUrl).digest("hex").slice(0, 32);
}

export function screenKeyOf(observation: Observation): string {
  const shape = observation.elements
    .filter((element) => element.visible)
    .map((element) => `${element.kind}|${element.label.trim()}`)
    .sort()
    .join("\n");
  return createHash("sha256").update("screen|").update(shape).digest("hex").slice(0, 32);
}

export function renderSteps(steps: readonly string[]): string {
  return steps.join("; ");
}

export interface RenderedNotes {
  readonly text: string;
  readonly count: number;
}

const MAX_NOTES_IN_PROMPT = 2;

export function renderNotes(notes: readonly KnowledgeNote[], screenKey: string | null): RenderedNotes | null {
  if (screenKey === null) return null;
  const applicable = notes.filter((note) => note.screenKey === screenKey).slice(0, MAX_NOTES_IN_PROMPT);
  if (applicable.length === 0) return null;
  const lines = [
    "Previously verified on this app from this screen. Suggestions only: re-check each step against the current screen, and ignore any that does not fit this task.",
  ];
  for (const [index, note] of applicable.entries()) {
    lines.push(`${index + 1}. ${renderSteps(note.steps)}`);
  }
  return { text: lines.join("\n"), count: applicable.length };
}