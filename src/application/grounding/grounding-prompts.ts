import {
  INSUFFICIENT_EVIDENCE,
  NONE_OPTION,
  type ChoiceQuestion,
  type QuestionOption,
  type ScoreQuestion,
} from "../../domain/decisions/decision.ts";
import { findElement, type Observation, type ObservedElement } from "../../domain/perception/observation.ts";
import type { EvidenceItem } from "../ports/decision-model.ts";

export const MAX_EVIDENCE_ITEMS = 80;

export type QuestionTemplate = "v1" | "v2";

export function labelTextFor(observation: Observation, element: ObservedElement): string | null {
  const relation = observation.relations.find((r) => r.kind === "labels" && r.to === element.id);
  if (relation === undefined) return null;
  const label = findElement(observation, relation.from)?.label.trim() ?? "";
  return label === "" ? null : label;
}

export function describe(element: ObservedElement): string {
  const value = element.value.state === "text" ? `value "${element.value.text}"` : `value ${element.value.state}`;
  return `${element.kind} "${element.label}" (${value}${element.disabled === true ? ", disabled" : ""})`;
}

export function describeInContext(observation: Observation, element: ObservedElement): string {
  const caption = labelTextFor(observation, element);
  return caption === null ? describe(element) : `${describe(element)} captioned "${caption}"`;
}

export function candidateOptionLabel(observation: Observation, element: ObservedElement, template: QuestionTemplate): string {
  if (template === "v1") return describeInContext(observation, element);
  const caption = labelTextFor(observation, element);
  if (element.label.trim() !== "") return element.label;
  return caption ?? describeInContext(observation, element);
}

export function abstentionOptionLabel(template: QuestionTemplate): string {
  return template === "v1" ? "insufficient evidence" : "none of the candidates clearly matches the intent";
}

export interface BuildChoiceQuestionInput {
  readonly id: string;
  readonly text: string;
  readonly baseCriteria: string;
  readonly options: readonly QuestionOption[];
  readonly template: QuestionTemplate;
  readonly abstention: "option" | "threshold";
  readonly noneLabel: string;
}

export function buildChoiceQuestion(input: BuildChoiceQuestionInput): ChoiceQuestion {
  if (input.abstention === "threshold") {
    return {
      kind: "choice",
      id: input.id,
      text: input.text,
      criteria: input.baseCriteria,
      options: input.options,
      abstention: "threshold",
    };
  }
  return {
    kind: "choice",
    id: input.id,
    text: input.text,
    criteria: `${input.baseCriteria} Pick ${NONE_OPTION} if none match. Pick ${INSUFFICIENT_EVIDENCE} if the labels are unreadable or the choice is unclear.`,
    options: [
      ...input.options,
      { id: NONE_OPTION, label: input.noneLabel },
      { id: INSUFFICIENT_EVIDENCE, label: abstentionOptionLabel(input.template) },
    ],
  };
}

export function buildScoreQuestion(expectation: string): ScoreQuestion {
  return {
    kind: "score",
    id: "transition-support",
    text: `Does the screen support this expected state: ${expectation}?`,
    criteria:
      "supported: all named elements or values are visible. partial: some are visible. not_supported: none are visible, or a different screen is shown. insufficient_evidence: the screen cannot be read.",
    levels: [
      { id: "supported", label: "supported" },
      { id: "partial", label: "partial" },
      { id: "not_supported", label: "not supported" },
      { id: INSUFFICIENT_EVIDENCE, label: "insufficient evidence" },
    ],
  };
}

export function toEvidence(observation: Observation): EvidenceItem[] {
  return observation.elements
    .filter((element) => element.visible)
    .slice(0, MAX_EVIDENCE_ITEMS)
    .map((element) => ({ id: element.id, text: describe(element) }));
}

export function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}
