import {
  DecisionError,
  INSUFFICIENT_EVIDENCE,
  validateAnswer,
  type DecisionAnswer,
} from "../../domain/decisions/decision.ts";
import { findElement, type ElementKind, type Observation, type ObservedElement } from "../../domain/perception/observation.ts";
import { callWithFallback, type ModelRoute } from "../models/route.ts";
import type { DecisionOutput, DecisionRequest, EvidenceItem } from "../ports/decision-model.ts";
import { ModelCallError } from "../ports/model-call-error.ts";
import type { ModelCallObserver } from "../ports/model-call-observer.ts";
import {
  evaluateChoiceAnswer,
  matchUniqueRecord as matchUniqueRow,
  type ChoiceAbstentionPolicy,
  type GroundingAbstention,
  type GroundingOutcome,
} from "./grounding-policy.ts";
import {
  buildChoiceQuestion,
  buildScoreQuestion,
  candidateOptionLabel,
  describeInContext,
  MAX_EVIDENCE_ITEMS,
  toEvidence,
  type QuestionTemplate,
} from "./grounding-prompts.ts";

export {
  duplicateOf,
  marginOf,
  type ChoiceAbstentionPolicy,
  type GroundingAbstention,
  type GroundingOutcome,
} from "./grounding-policy.ts";
export {
  abstentionOptionLabel,
  candidateOptionLabel,
  describe,
  describeInContext,
  labelTextFor,
  MAX_EVIDENCE_ITEMS,
  normalize,
  toEvidence,
  type QuestionTemplate,
} from "./grounding-prompts.ts";

export const MAX_CHOICE_CANDIDATES = 40;

export const CONTROL_CANDIDATE_KINDS: readonly ElementKind[] = [
  "button",
  "link",
  "tab",
  "menu_item",
  "icon_button",
  "checkbox",
  "dropdown",
];
export const FIELD_CANDIDATE_KINDS: readonly ElementKind[] = ["text_field", "date_field", "dropdown", "checkbox"];

export interface ScoreOutcome {
  readonly status: "scored";
  readonly level: string;
  readonly confidence: number;
  readonly servedBy: string;
}

export interface GroundingDeps {
  readonly primary: ModelRoute<DecisionRequest, DecisionOutput>;
  readonly fallback: ModelRoute<DecisionRequest, DecisionOutput>;
  readonly timeoutMs: number;
  readonly observe?: ModelCallObserver;
  readonly template?: QuestionTemplate;
  readonly abstention?: ChoiceAbstentionPolicy;
}

export interface GroundingRequestBase {
  readonly observation: Observation;
  readonly signal: AbortSignal;
}

export class GroundingService {
  constructor(private readonly deps: GroundingDeps) {}

  selectControl(input: GroundingRequestBase & { readonly intent: string }): Promise<GroundingOutcome<ObservedElement>> {
    return this.choose({ ...input, kinds: CONTROL_CANDIDATE_KINDS, questionId: "select-control", what: "control" });
  }

  selectField(input: GroundingRequestBase & { readonly intent: string }): Promise<GroundingOutcome<ObservedElement>> {
    return this.choose({ ...input, kinds: FIELD_CANDIDATE_KINDS, questionId: "select-field", what: "field" });
  }

  matchUniqueRecord(input: { readonly observation: Observation; readonly identity: string }): GroundingOutcome<ObservedElement> {
    return matchUniqueRow(input.observation, input.identity);
  }

  async scoreTransition(
    input: GroundingRequestBase & { readonly expectation: string },
  ): Promise<ScoreOutcome | { status: "abstained"; reason: GroundingAbstention; detail: string }> {
    const question = buildScoreQuestion(input.expectation);
    const routed = await this.ask(question, toEvidence(input.observation), input.signal, input.observation.id);
    if (routed.kind !== "ok") return { status: "abstained", reason: routed.reason, detail: routed.detail };
    if (routed.answer.kind !== "score") return { status: "abstained", reason: "invalid_answer", detail: "unexpected answer kind" };
    if (routed.answer.level === INSUFFICIENT_EVIDENCE) {
      return { status: "abstained", reason: "insufficient_evidence", detail: "model reported insufficient evidence" };
    }
    return { status: "scored", level: routed.answer.level, confidence: routed.answer.confidence, servedBy: routed.servedBy };
  }

  private async choose(input: GroundingRequestBase & {
    readonly intent: string;
    readonly kinds: readonly ElementKind[];
    readonly questionId: string;
    readonly what: "control" | "field";
  }): Promise<GroundingOutcome<ObservedElement>> {
    const candidates = input.observation.elements.filter((element) => element.visible && input.kinds.includes(element.kind));
    if (candidates.length === 0) {
      return { status: "abstained", reason: "no_candidates", detail: `no visible ${input.what} candidates` };
    }
    if (candidates.length > MAX_CHOICE_CANDIDATES) {
      return { status: "abstained", reason: "too_many_candidates", detail: `${candidates.length} candidates exceed the limit` };
    }

    const template = this.deps.template ?? "v1";
    const abstention = this.deps.abstention ?? { mode: "option" as const };
    const question = buildChoiceQuestion({
      id: input.questionId,
      text: `Which ${input.what} best matches this intent: ${input.intent}?`,
      baseCriteria: `Pick the single ${input.what} whose visible label and value match the intent.`,
      options: candidates.map((element) => ({ id: element.id, label: candidateOptionLabel(input.observation, element, template) })),
      template,
      abstention: abstention.mode,
      noneLabel: "none of the candidates",
    });
    const evidence = candidates.map((element) => ({ id: element.id, text: describeInContext(input.observation, element) }));
    const routed = await this.ask(question, evidence, input.signal, input.observation.id);
    if (routed.kind !== "ok") return { status: "abstained", reason: routed.reason, detail: routed.detail };
    if (routed.answer.kind !== "choice") return { status: "abstained", reason: "invalid_answer", detail: "unexpected answer kind" };

    const evaluated = evaluateChoiceAnswer(routed.answer, abstention, input.what, candidates, (id) => findElement(input.observation, id));
    if (evaluated.status === "abstained") return evaluated;
    return {
      status: "grounded",
      value: evaluated.element,
      evidenceIds: routed.answer.evidenceIds,
      servedBy: routed.servedBy,
      fallbackReason: routed.fallbackReason,
      probability: evaluated.probability,
      margin: evaluated.margin,
    };
  }

  private async ask(
    question: DecisionRequest["question"],
    evidence: readonly EvidenceItem[],
    signal: AbortSignal,
    observationId: string,
  ): Promise<
    | { kind: "ok"; answer: DecisionAnswer; servedBy: string; fallbackReason: string | null }
    | { kind: "abstain"; reason: GroundingAbstention; detail: string }
  > {
    if (evidence.length > MAX_EVIDENCE_ITEMS) {
      return { kind: "abstain", reason: "too_many_candidates", detail: `${evidence.length} evidence items exceed the limit` };
    }
    const request: DecisionRequest = { question, evidence, signal, timeoutMs: this.deps.timeoutMs };
    const base = { role: "decision" as const, observationId, questionId: question.id, configuredModel: this.deps.primary.model };
    try {
      const outcome = await callWithFallback(this.deps.primary, this.deps.fallback, request, signal);
      const answer = validateAnswer(question, outcome.result.answer);
      const meta = outcome.result.metadata;
      this.deps.observe?.({
        ...base,
        servedBy: outcome.servedBy,
        promptVersion: meta.promptVersion,
        fallbackReason: outcome.fallbackReason,
        promptTokens: meta.promptTokens,
        completionTokens: meta.completionTokens,
        costUsd: meta.costUsd,
        latencyMs: meta.latencyMs,
        outcome: "ok",
        failure: null,
      });
      return { kind: "ok", answer, servedBy: outcome.servedBy, fallbackReason: outcome.fallbackReason };
    } catch (error) {
      if (error instanceof DecisionError) {
        this.observeFailure(base, "invalid_answer");
        return { kind: "abstain", reason: "invalid_answer", detail: error.issues.join("; ") };
      }
      if (error instanceof ModelCallError) {
        this.observeFailure(base, error.kind);
        return { kind: "abstain", reason: "model_failed", detail: error.kind };
      }
      throw error;
    }
  }

  private observeFailure(base: { role: "decision"; observationId: string; questionId: string; configuredModel: string }, failure: string): void {
    this.deps.observe?.({
      ...base,
      servedBy: null,
      promptVersion: null,
      fallbackReason: null,
      promptTokens: null,
      completionTokens: null,
      costUsd: null,
      latencyMs: null,
      outcome: "failed",
      failure,
    });
  }
}
