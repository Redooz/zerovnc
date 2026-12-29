import type { ModelRoute } from "../../../src/application/models/route.ts";
import type { DecisionOutput, DecisionRequest } from "../../../src/application/ports/decision-model.ts";
import type { ModelCallMetadata } from "../../../src/application/ports/perception-model.ts";
import { validateAnswer, type BooleanAnswer, type BooleanQuestion } from "../../../src/domain/decisions/decision.ts";
import type { LedgerState } from "../../spend/ledger.ts";
import { callWithSpendGuard, type SpendGuard } from "./spend-guard.ts";

export interface DecisionJudgeInput {
  readonly request: DecisionRequest & { readonly question: BooleanQuestion };
  readonly route: ModelRoute<DecisionRequest, DecisionOutput>;
  readonly spendGuard: SpendGuard;
}

export interface DecisionJudgeResult {
  readonly answer: BooleanAnswer["answer"];
  readonly probabilityYes: number;
  readonly confidence: number;
  readonly evidenceIds: readonly string[];
  readonly metadata: ModelCallMetadata;
  readonly ledger: LedgerState;
  readonly recordedCostUsd: number;
}

export async function scoreDecisionJudge(input: DecisionJudgeInput): Promise<DecisionJudgeResult> {
  const guarded = await callWithSpendGuard(input.route, input.request, input.spendGuard);
  const { answer, metadata } = guarded.output;
  if (answer.kind !== "boolean") {
    throw new Error(`Expected boolean answer for decision judge, received ${answer.kind}`);
  }
  validateAnswer(input.request.question, answer);
  return {
    answer: answer.answer,
    probabilityYes: answer.probabilityYes,
    confidence: answer.confidence,
    evidenceIds: [...answer.evidenceIds],
    metadata,
    ledger: guarded.ledger,
    recordedCostUsd: guarded.recordedCostUsd,
  };
}
