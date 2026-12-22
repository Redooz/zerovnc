import type { ChoiceQuestion } from "../../domain/decisions/decision.ts";
import type { ElementKind, NumberedBox, Observation, ObservedElement } from "../../domain/perception/observation.ts";
import type { EvidenceItem } from "../ports/decision-model.ts";
import { evaluateChoiceSelection, type ChoiceAbstentionPolicy } from "./grounding-policy.ts";
import {
  buildChoiceQuestion,
  candidateOptionLabel,
  describeInContext,
  type QuestionTemplate,
} from "./grounding-prompts.ts";

export const MAX_NUMBERED_CANDIDATES = 40;

export interface NumberedEntry {
  readonly number: number;
  readonly optionId: string;
  readonly element: ObservedElement;
}

export interface NumberedCandidates {
  readonly entries: readonly NumberedEntry[];
  readonly overlay: readonly NumberedBox[];
  readonly evidence: readonly EvidenceItem[];
  readonly question: ChoiceQuestion;
}

export type NumberedResult =
  | { readonly status: "ready"; readonly candidates: NumberedCandidates }
  | { readonly status: "abstained"; readonly reason: "no_candidates" | "too_many_candidates"; readonly detail: string };

export function buildNumberedCandidates(
  observation: Observation,
  intent: string,
  kinds: readonly ElementKind[],
  what: "control" | "field",
  template: QuestionTemplate = "v1",
  abstention: "option" | "threshold" = "option",
): NumberedResult {
  const visible = observation.elements
    .filter((element) => element.visible && kinds.includes(element.kind))
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  if (visible.length === 0) return { status: "abstained", reason: "no_candidates", detail: `no visible ${what} candidates` };
  if (visible.length > MAX_NUMBERED_CANDIDATES) {
    return { status: "abstained", reason: "too_many_candidates", detail: `${visible.length} candidates exceed the limit` };
  }

  const entries: NumberedEntry[] = visible.map((element, index) => ({
    number: index + 1,
    optionId: `n${index + 1}`,
    element,
  }));
  const question = buildChoiceQuestion({
    id: "select-numbered",
    text: `Which numbered ${what} on the screenshot best matches this intent: ${intent}?`,
    baseCriteria: `Pick the number of the single ${what} whose label matches the intent.`,
    options: entries.map((entry) => ({
      id: entry.optionId,
      label: `box ${entry.number}: ${candidateOptionLabel(observation, entry.element, template)}`,
    })),
    template,
    abstention,
    noneLabel: "none of the numbered boxes",
  });
  return {
    status: "ready",
    candidates: {
      entries,
      overlay: entries.map((entry) => ({ number: entry.number, box: entry.element.box })),
      evidence: entries.map((entry) => ({ id: entry.optionId, text: `box ${entry.number}: ${describeInContext(observation, entry.element)}` })),
      question,
    },
  };
}

export type ResolvedNumber =
  | { readonly status: "grounded"; readonly element: ObservedElement; readonly number: number }
  | { readonly status: "abstained"; readonly reason: "no_match" | "insufficient_evidence" | "invalid_answer" };

export function resolveNumberedChoice(
  candidates: NumberedCandidates,
  selected: string,
  probability: number | null = null,
  threshold: number | null = null,
  margin: number | null = null,
  minMargin: number | null = null,
): ResolvedNumber {
  const policy: ChoiceAbstentionPolicy =
    threshold !== null
      ? { mode: "threshold", threshold, ...(minMargin !== null ? { minMargin } : {}) }
      : { mode: "option" };
  if (threshold === null && minMargin !== null && margin !== null && margin < minMargin) {
    return { status: "abstained", reason: "insufficient_evidence" };
  }
  const evaluated = evaluateChoiceSelection({
    selected,
    probability,
    margin,
    abstention: policy,
    what: "control",
    candidates: candidates.entries.map((e) => e.element),
    findByOptionId: (optionId) => candidates.entries.find((candidate) => candidate.optionId === optionId)?.element,
  });
  if (evaluated.status === "abstained") {
    if (evaluated.reason === "no_match") return { status: "abstained", reason: "no_match" };
    if (evaluated.reason === "invalid_answer" || evaluated.reason === "ambiguous_duplicate") {
      return { status: "abstained", reason: "invalid_answer" };
    }
    return { status: "abstained", reason: "insufficient_evidence" };
  }
  const entry = candidates.entries.find((candidate) => candidate.element === evaluated.element)!;
  return { status: "grounded", element: entry.element, number: entry.number };
}
