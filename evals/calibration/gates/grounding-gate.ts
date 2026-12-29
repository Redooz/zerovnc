import type { ModelRoute } from "../../../src/application/models/route.ts";
import type { DecisionOutput, DecisionRequest } from "../../../src/application/ports/decision-model.ts";
import type { ModelCallMetadata } from "../../../src/application/ports/perception-model.ts";
import type { ChoiceQuestion } from "../../../src/domain/decisions/decision.ts";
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

function computeTopMargin(probabilities: Readonly<Record<string, number>>): number {
  const values = Object.values(probabilities).sort((a, b) => b - a);
  if (values.length === 0) return 0;
  if (values.length === 1) return values[0]!;
  return values[0]! - values[1]!;
}

export async function scoreGroundingGate(input: GroundingGateInput): Promise<GroundingGateResult> {
  const guarded = await callWithSpendGuard(input.route, input.request, input.spendGuard);
  const { answer, metadata } = guarded.output;
  if (answer.kind !== "choice") {
    throw new Error(`Expected choice answer for grounding gate, received ${answer.kind}`);
  }
  const probability = ownValue(answer.probabilities, answer.selected);
  if (probability === undefined) {
    throw new Error(`Grounding choice answer missing probability for selected option ${JSON.stringify(answer.selected)}`);
  }
  return {
    selected: answer.selected,
    probability,
    margin: computeTopMargin(answer.probabilities),
    probabilities: { ...answer.probabilities },
    confidence: answer.confidence,
    inBox: input.inBox,
    metadata,
    ledger: guarded.ledger,
    recordedCostUsd: guarded.recordedCostUsd,
  };
}
