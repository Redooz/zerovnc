import { marginOf } from "../../../src/application/grounding/grounding-policy.ts";
import type { ModelRoute } from "../../../src/application/models/route.ts";
import type { DecisionOutput, DecisionRequest } from "../../../src/application/ports/decision-model.ts";
import type { ModelCallMetadata } from "../../../src/application/ports/perception-model.ts";
import { validateAnswer, type ChoiceQuestion } from "../../../src/domain/decisions/decision.ts";
import { ownValue } from "../../diagnosis/object-utils.ts";
import type { LedgerState } from "../../spend/ledger.ts";
import { callWithSpendGuard, type SpendGuard } from "./spend-guard.ts";

export interface GroundingGateInput {
  readonly request: DecisionRequest & { readonly question: ChoiceQuestion };
  readonly inBox: boolean;
  readonly route: ModelRoute<DecisionRequest, DecisionOutput>;
  readonly spendGuard: SpendGuard;
}

export interface GroundingGateResult {
  readonly selected: string;
  readonly probability: number;
  readonly margin: number;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly confidence: number;
  readonly inBox: boolean;
  readonly metadata: ModelCallMetadata;
  readonly ledger: LedgerState;
  readonly recordedCostUsd: number;
}

export async function scoreGroundingGate(input: GroundingGateInput): Promise<GroundingGateResult> {
  const guarded = await callWithSpendGuard(input.route, input.request, input.spendGuard);
  const { answer, metadata } = guarded.output;
  if (answer.kind !== "choice") {
    throw new Error(`Expected choice answer for grounding gate, received ${answer.kind}`);
  }
  validateAnswer(input.request.question, answer);
  const probability = ownValue(answer.probabilities, answer.selected);
  if (probability === undefined) {
    throw new Error(`Grounding choice answer missing probability for selected option ${JSON.stringify(answer.selected)}`);
  }
  const margin = marginOf(answer.probabilities, answer.selected);
  if (margin === null) {
    throw new Error(`Grounding choice answer could not compute margin for ${JSON.stringify(answer.selected)}`);
  }
  return {
    selected: answer.selected,
    probability,
    margin,
    probabilities: { ...answer.probabilities },
    confidence: answer.confidence,
    inBox: input.inBox,
    metadata,
    ledger: guarded.ledger,
    recordedCostUsd: guarded.recordedCostUsd,
  };
}
