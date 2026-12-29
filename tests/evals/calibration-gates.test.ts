import { describe, expect, it } from "bun:test";
import {
  auditPerceptionDisabledState,
  scoreDecisionJudge,
  scoreGroundingGate,
  scoreVerificationGate,
} from "../../evals/calibration/index.ts";
import { BudgetExceededError, emptyLedger } from "../../evals/spend/ledger.ts";
import type { ModelRoute } from "../../src/application/models/route.ts";
import type { DecisionOutput, DecisionRequest } from "../../src/application/ports/decision-model.ts";
import type { ModelCallMetadata } from "../../src/application/ports/perception-model.ts";
import type { BooleanQuestion, ChoiceQuestion, ScoreQuestion } from "../../src/domain/decisions/decision.ts";
import type { ObservedElement } from "../../src/domain/perception/observation.ts";

function makeMetadata(costUsd: number | null = 0.02): ModelCallMetadata {
  return {
    model: "openai/gpt-5-mini",
    servedBy: "openai/gpt-5-mini",
    promptVersion: "v1",
    promptTokens: 100,
    completionTokens: 20,
    costUsd,
    latencyMs: 120,
  };
}

function makeFakeRoute(
  output: DecisionOutput,
  calls?: DecisionRequest[],
): ModelRoute<DecisionRequest, DecisionOutput> {
  return {
    model: "openai/gpt-5-mini",
    async call(request: DecisionRequest): Promise<DecisionOutput> {
      calls?.push(request);
      return output;
    },
  };
}

function makeElement(id: string, disabled?: boolean): ObservedElement {
  return {
    id,
    label: `Element ${id}`,
    kind: "button",
    value: { state: "not_applicable" },
    box: { x: 0, y: 0, w: 10, h: 10 },
    visible: true,
    disabled,
  };
}

const CHOICE_QUESTION: ChoiceQuestion = {
  kind: "choice",
  id: "select_save",
  text: "Select Save button",
  criteria: "Pick the exact Save control",
  options: [
    { id: "e1", label: "Save" },
    { id: "e2", label: "Cancel" },
    { id: "none", label: "None" },
    { id: "insufficient_evidence", label: "Insufficient evidence" },
  ],
};

const SCORE_QUESTION: ScoreQuestion = {
  kind: "score",
  id: "verify_transition",
  text: "Did the expected transition happen?",
  criteria: "Compare before and after evidence",
  levels: [
    { id: "supported", label: "Supported" },
    { id: "contradicted", label: "Contradicted" },
    { id: "insufficient_evidence", label: "Insufficient evidence" },
  ],
};

const BOOLEAN_QUESTION: BooleanQuestion = {
  kind: "boolean",
  id: "has_duplicate",
  text: "Did the agent create a duplicate record?",
  criteria: "True iff two matching records exist",
};

describe("semantic gate adapters & spend guard", () => {
  it("scores grounding gate and extracts selected probability, margin, inBox, and real cost", async () => {
    const calls: DecisionRequest[] = [];
    const route = makeFakeRoute(
      {
        answer: {
          kind: "choice",
          questionId: CHOICE_QUESTION.id,
          selected: "e1",
          probabilities: { e1: 0.72, e2: 0.2, none: 0.05, insufficient_evidence: 0.03 },
          confidence: 0.72,
          evidenceIds: ["obs-1"],
        },
        metadata: makeMetadata(0.015),
      },
      calls,
    );

    const result = await scoreGroundingGate({
      request: {
        question: CHOICE_QUESTION,
        evidence: [{ id: "obs-1", text: "Save button visible" }],
        signal: new AbortController().signal,
        timeoutMs: 5000,
      },
      inBox: true,
      route,
      spendGuard: {
        ledger: emptyLedger(1),
        estimatedCostUsd: 0.05,
        runId: "cal-1",
        category: "grounding",
        now: () => "2026-12-29T00:00:00.000Z",
      },
    });

    expect(calls).toHaveLength(1);
    expect(result.selected).toBe("e1");
    expect(result.probability).toBe(0.72);
    expect(result.margin).toBeCloseTo(0.52, 6);
    expect(result.inBox).toBe(true);
    expect(result.recordedCostUsd).toBe(0.015);
    expect(result.ledger.spentUsd).toBeCloseTo(0.015, 6);
    expect(result.ledger.runs).toHaveLength(1);
  });

  it("scores verification gate, extracts probabilitySupported, and falls back to estimated cost when metadata.costUsd is null", async () => {
    const route = makeFakeRoute({
      answer: {
        kind: "score",
        questionId: SCORE_QUESTION.id,
        level: "supported",
        probabilities: { supported: 0.81, contradicted: 0.12, insufficient_evidence: 0.07 },
        confidence: 0.81,
        evidenceIds: ["ev-1"],
      },
      metadata: makeMetadata(null),
    });

    const result = await scoreVerificationGate({
      request: {
        question: SCORE_QUESTION,
        evidence: [{ id: "ev-1", text: "Saved toast shown" }],
        signal: new AbortController().signal,
        timeoutMs: 5000,
      },
      route,
      spendGuard: {
        ledger: emptyLedger(1),
        estimatedCostUsd: 0.04,
        runId: "cal-2",
        category: "verification",
      },
    });

    expect(result.level).toBe("supported");
    expect(result.probabilitySupported).toBe(0.81);
    expect(result.probabilities).toEqual({ supported: 0.81, contradicted: 0.12, insufficient_evidence: 0.07 });
    expect(result.recordedCostUsd).toBe(0.04);
    expect(result.ledger.spentUsd).toBeCloseTo(0.04, 6);
  });

  it("scores binary decision judge and preserves verbatim probabilityYes", async () => {
    const route = makeFakeRoute({
      answer: {
        kind: "boolean",
        questionId: BOOLEAN_QUESTION.id,
        answer: "no",
        probabilityYes: 0.23,
        confidence: 0.77,
        evidenceIds: ["tr-1"],
      },
      metadata: makeMetadata(0.01),
    });

    const result = await scoreDecisionJudge({
      request: {
        question: BOOLEAN_QUESTION,
        evidence: [{ id: "tr-1", text: "Single row in table" }],
        signal: new AbortController().signal,
        timeoutMs: 5000,
      },
      route,
      spendGuard: {
        ledger: emptyLedger(1),
        estimatedCostUsd: 0.02,
        runId: "cal-3",
        category: "decision_judge",
      },
    });

    expect(result.answer).toBe("no");
    expect(result.probabilityYes).toBe(0.23);
    expect(result.evidenceIds).toEqual(["tr-1"]);
    expect(result.recordedCostUsd).toBe(0.01);
  });

  it("fails closed on BudgetExceededError without calling the route", async () => {
    const calls: DecisionRequest[] = [];
    const route = makeFakeRoute(
      {
        answer: {
          kind: "boolean",
          questionId: BOOLEAN_QUESTION.id,
          answer: "yes",
          probabilityYes: 0.9,
          confidence: 0.9,
          evidenceIds: [],
        },
        metadata: makeMetadata(0.01),
      },
      calls,
    );

    await expect(
      scoreDecisionJudge({
        request: {
          question: BOOLEAN_QUESTION,
          evidence: [],
          signal: new AbortController().signal,
          timeoutMs: 5000,
        },
        route,
        spendGuard: {
          ledger: emptyLedger(0.01),
          estimatedCostUsd: 0.05,
          runId: "cal-cap",
          category: "decision_judge",
        },
      }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(calls).toHaveLength(0);
  });

  it("rejects mismatched answer kinds and missing supported probability keys", async () => {
    const wrongKindRoute = makeFakeRoute({
      answer: {
        kind: "boolean",
        questionId: CHOICE_QUESTION.id,
        answer: "yes",
        probabilityYes: 0.9,
        confidence: 0.9,
        evidenceIds: [],
      },
      metadata: makeMetadata(0.01),
    });

    await expect(
      scoreGroundingGate({
        request: { question: CHOICE_QUESTION, evidence: [], signal: new AbortController().signal, timeoutMs: 1000 },
        inBox: false,
        route: wrongKindRoute,
        spendGuard: { ledger: emptyLedger(1), estimatedCostUsd: 0.01, runId: "r", category: "g" },
      }),
    ).rejects.toThrow(/Expected choice answer/);

    const missingKeyRoute = makeFakeRoute({
      answer: {
        kind: "score",
        questionId: SCORE_QUESTION.id,
        level: "contradicted",
        probabilities: { contradicted: 0.9, insufficient_evidence: 0.1 },
        confidence: 0.9,
        evidenceIds: [],
      },
      metadata: makeMetadata(0.01),
    });

    await expect(
      scoreVerificationGate({
        request: { question: SCORE_QUESTION, evidence: [], signal: new AbortController().signal, timeoutMs: 1000 },
        route: missingKeyRoute,
        spendGuard: { ledger: emptyLedger(1), estimatedCostUsd: 0.01, runId: "r", category: "v" },
      }),
    ).rejects.toThrow(/missing probability for "supported"/);
  });
});

describe("auditPerceptionDisabledState", () => {
  it("counts exhaustive unlabeled disabled elements as false flags and ignores them on non-exhaustive screens", () => {
    const report = auditPerceptionDisabledState([
      {
        screenId: "exhaustive-1",
        exhaustive: true,
        elements: [
          makeElement("e1", true),
          makeElement("e2", true),
          makeElement("e3", false),
          makeElement("e4", true),
        ],
        groundTruth: [
          { elementId: "e1", disabled: true },
          { elementId: "e2", disabled: false },
          { elementId: "e3", disabled: false },
          { elementId: "missing-disabled", disabled: true },
        ],
      },
      {
        screenId: "partial-1",
        exhaustive: false,
        elements: [makeElement("p1", false), makeElement("p-extra", true)],
        groundTruth: [{ elementId: "p1", disabled: true }],
      },
    ]);

    expect(report.tp).toBe(1);
    expect(report.fp).toBe(2);
    expect(report.tn).toBe(1);
    expect(report.fn).toBe(2);
    expect(report.missingCount).toBe(1);
    expect(report.precision).toBeCloseTo(1 / 3, 6);
    expect(report.recall).toBeCloseTo(1 / 3, 6);
    expect(report.falseFlags).toEqual([
      { screenId: "exhaustive-1", elementId: "e2", reason: "predicted_disabled_on_enabled" },
      { screenId: "exhaustive-1", elementId: "e4", reason: "unlabeled_disabled_on_exhaustive_screen" },
    ]);
  });

  it("returns null precision and recall when denominators are zero", () => {
    const report = auditPerceptionDisabledState([
      {
        screenId: "empty-1",
        exhaustive: true,
        elements: [makeElement("e1", false)],
        groundTruth: [{ elementId: "e1", disabled: false }],
      },
    ]);
    expect(report.precision).toBeNull();
    expect(report.recall).toBeNull();
    expect(report.falseFlags).toEqual([]);
  });
});
