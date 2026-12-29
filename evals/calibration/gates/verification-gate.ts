import type { ModelRoute } from "../../../src/application/models/route.ts";
import type { DecisionOutput, DecisionRequest } from "../../../src/application/ports/decision-model.ts";
import type { ModelCallMetadata } from "../../../src/application/ports/perception-model.ts";
import { validateAnswer, type ScoreQuestion } from "../../../src/domain/decisions/decision.ts";
import { ownValue } from "../../diagnosis/object-utils.ts";
import type { LedgerState } from "../../spend/ledger.ts";
import { callWithSpendGuard, type SpendGuard } from "./spend-guard.ts";

export interface VerificationGateInput {
  readonly request: DecisionRequest & { readonly question: ScoreQuestion };
  readonly supportedKey?: string;
  readonly route: ModelRoute<DecisionRequest, DecisionOutput>;
  readonly spendGuard: SpendGuard;
}

export interface VerificationGateResult {
  readonly level: string;
  readonly probabilitySupported: number;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly confidence: number;
  readonly metadata: ModelCallMetadata;
  readonly ledger: LedgerState;
  readonly recordedCostUsd: number;
}

export async function scoreVerificationGate(input: VerificationGateInput): Promise<VerificationGateResult> {
  const supportedKey = input.supportedKey ?? "supported";
  const guarded = await callWithSpendGuard(input.route, input.request, input.spendGuard);
  const { answer, metadata } = guarded.output;
  if (answer.kind !== "score") {
    throw new Error(`Expected score answer for verification gate, received ${answer.kind}`);
  }
  validateAnswer(input.request.question, answer);
  const probabilitySupported = ownValue(answer.probabilities, supportedKey);
  if (probabilitySupported === undefined) {
    throw new Error(`Verification score answer missing probability for ${JSON.stringify(supportedKey)}`);
  }
  return {
    level: answer.level,
    probabilitySupported,
    probabilities: { ...answer.probabilities },
    confidence: answer.confidence,
    metadata,
    ledger: guarded.ledger,
    recordedCostUsd: guarded.recordedCostUsd,
  };
}
