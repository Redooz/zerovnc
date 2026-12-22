import { INSUFFICIENT_EVIDENCE, NONE_OPTION, type ChoiceAnswer } from "../../domain/decisions/decision.ts";
import type { Observation, ObservedElement } from "../../domain/perception/observation.ts";
import { normalize } from "./grounding-prompts.ts";

export type GroundingAbstention =
  | "no_candidates"
  | "too_many_candidates"
  | "insufficient_evidence"
  | "no_match"
  | "ambiguous"
  | "model_failed"
  | "invalid_answer"
  | "below_threshold"
  | "ambiguous_margin"
  | "ambiguous_duplicate";

export type GroundingOutcome<T> =
  | {
      readonly status: "grounded";
      readonly value: T;
      readonly evidenceIds: readonly string[];
      readonly servedBy: string;
      readonly fallbackReason: string | null;
      readonly probability: number | null;
      readonly margin: number | null;
    }
  | { readonly status: "abstained"; readonly reason: GroundingAbstention; readonly detail: string };

export type ChoiceAbstentionPolicy =
  | { readonly mode: "option"; readonly minMargin?: number }
  | { readonly mode: "threshold"; readonly threshold: number; readonly minMargin?: number };

export type ChoiceEvaluation =
  | {
      readonly status: "selected";
      readonly element: ObservedElement;
      readonly probability: number | null;
      readonly margin: number | null;
    }
  | { readonly status: "abstained"; readonly reason: GroundingAbstention; readonly detail: string };

export interface EvaluateChoiceInput {
  readonly selected: string;
  readonly probability: number | null;
  readonly margin: number | null;
  readonly abstention: ChoiceAbstentionPolicy;
  readonly what: "control" | "field";
  readonly candidates: readonly ObservedElement[];
  readonly findByOptionId: (optionId: string) => ObservedElement | undefined;
}

export function evaluateChoiceSelection(input: EvaluateChoiceInput): ChoiceEvaluation {
  const { selected, probability, margin, abstention, what } = input;
  if (abstention.mode === "threshold" && (probability === null || probability < abstention.threshold)) {
    return { status: "abstained", reason: "below_threshold", detail: `top probability ${probability ?? "missing"} below ${abstention.threshold}` };
  }
  if (abstention.minMargin !== undefined && margin !== null && margin < abstention.minMargin) {
    return { status: "abstained", reason: "ambiguous_margin", detail: `margin ${margin.toFixed(2)} below ${abstention.minMargin}` };
  }
  if (selected === NONE_OPTION) return { status: "abstained", reason: "no_match", detail: `no candidate matches the ${what}` };
  if (selected === INSUFFICIENT_EVIDENCE) {
    return { status: "abstained", reason: "insufficient_evidence", detail: `model could not choose a ${what}` };
  }
  const element = input.findByOptionId(selected);
  if (element === undefined) {
    return { status: "abstained", reason: "invalid_answer", detail: "selected element is not in the observation" };
  }
  const twin = duplicateOf(element, input.candidates);
  if (twin !== null) {
    return { status: "abstained", reason: "ambiguous_duplicate", detail: `${element.kind} "${element.label}" also appears as ${twin.id}` };
  }
  return { status: "selected", element, probability, margin };
}

export function evaluateChoiceAnswer(
  answer: ChoiceAnswer,
  policy: ChoiceAbstentionPolicy,
  what: "control" | "field",
  candidates: readonly ObservedElement[],
  findByOptionId: (optionId: string) => ObservedElement | undefined,
): ChoiceEvaluation {
  return evaluateChoiceSelection({
    selected: answer.selected,
    probability: answer.probabilities[answer.selected] ?? null,
    margin: marginOf(answer.probabilities, answer.selected),
    abstention: policy,
    what,
    candidates,
    findByOptionId,
  });
}

export function matchUniqueRecord(observation: Observation, identity: string): GroundingOutcome<ObservedElement> {
  const needle = normalize(identity);
  if (needle === "") {
    return { status: "abstained", reason: "no_match", detail: "identity is empty" };
  }
  const pattern = new RegExp(`(^|\\s)${escapeRegExp(needle)}(\\s|$)`);
  const rows = observation.elements.filter(
    (element) => element.visible && element.kind === "table_row" && pattern.test(normalize(element.label)),
  );
  if (rows.length === 0) return { status: "abstained", reason: "no_match", detail: "no visible row matches" };
  if (rows.length > 1) {
    return { status: "abstained", reason: "ambiguous", detail: `${rows.length} visible rows match` };
  }
  const [row] = rows;
  if (row === undefined) return { status: "abstained", reason: "no_match", detail: "no visible row matches" };
  return { status: "grounded", value: row, evidenceIds: [row.id], servedBy: "code", fallbackReason: null, probability: null, margin: null };
}

export function marginOf(probabilities: Readonly<Record<string, number>>, selected: string): number | null {
  const own = probabilities[selected];
  if (own === undefined) return null;
  const others = Object.entries(probabilities).filter(([key]) => key !== selected).map(([, value]) => value);
  if (others.length === 0) return null;
  return own - Math.max(...others);
}

export function duplicateOf(element: ObservedElement, candidates: readonly ObservedElement[]): ObservedElement | null {
  const name = normalize(element.label);
  if (name === "") return null;
  return candidates.find((other) => other.id !== element.id && other.kind === element.kind && normalize(other.label) === name) ?? null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
