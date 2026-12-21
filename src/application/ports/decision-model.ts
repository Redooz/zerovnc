import type { DecisionAnswer, DecisionQuestion } from "../../domain/decisions/decision.ts";
import type { ModelCallMetadata } from "./perception-model.ts";

export interface EvidenceItem {
  readonly id: string;
  readonly text: string;
}

export interface DecisionRequest {
  readonly question: DecisionQuestion;
  readonly evidence: readonly EvidenceItem[];
  readonly image?: Uint8Array;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface DecisionOutput {
  readonly answer: DecisionAnswer;
  readonly metadata: ModelCallMetadata;
}
