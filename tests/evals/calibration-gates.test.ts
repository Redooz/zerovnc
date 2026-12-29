import { describe, expect, it } from "bun:test";
import {
  auditPerceptionDisabledState,
  callWithSpendGuard,
  scoreDecisionJudge,
  scoreGroundingGate,
  scoreVerificationGate,
} from "../../evals/calibration/index.ts";
import { BudgetExceededError, emptyLedger, type LedgerState } from "../../evals/spend/ledger.ts";
import type { ModelRoute } from "../../src/application/models/route.ts";
import type { DecisionOutput, DecisionRequest } from "../../src/application/ports/decision-model.ts";
import type { ModelCallMetadata } from "../../src/application/ports/perception-model.ts";
import {
  DecisionError,
  type BooleanQuestion,
  type ChoiceQuestion,
  type ScoreQuestion,
} from "../../src/domain/decisions/decision.ts";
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

  it("validates answers across all three gate adapters and persists spend even when validation fails", async () => {
    const persisted: LedgerState[] = [];
    const persist = (state: LedgerState) => persisted.push(state);

    const badGroundingRoute = makeFakeRoute({
      answer: {
        kind: "choice",
        questionId: CHOICE_QUESTION.id,
        selected: "e2",
        probabilities: { e1: 0.7, e2: 0.2, none: 0.05, insufficient_evidence: 0.05 },
        confidence: 0.7,
        evidenceIds: [],
      },
      metadata: makeMetadata(0.012),
    });
    await expect(
      scoreGroundingGate({
        request: { question: CHOICE_QUESTION, evidence: [], signal: new AbortController().signal, timeoutMs: 1000 },
        inBox: true,
        route: badGroundingRoute,
        spendGuard: { ledger: emptyLedger(1), estimatedCostUsd: 0.05, runId: "r1", category: "g", persist },
      }),
    ).rejects.toBeInstanceOf(DecisionError);
    expect(persisted.at(-1)?.spentUsd).toBeCloseTo(0.012, 6);

    const badVerificationRoute = makeFakeRoute({
      answer: {
        kind: "score",
        questionId: "wrong_id",
        level: "supported",
        probabilities: { supported: 0.8, contradicted: 0.1, insufficient_evidence: 0.1 },
        confidence: 0.8,
        evidenceIds: [],
      },
      metadata: makeMetadata(0.013),
    });
    await expect(
      scoreVerificationGate({
        request: { question: SCORE_QUESTION, evidence: [], signal: new AbortController().signal, timeoutMs: 1000 },
        route: badVerificationRoute,
        spendGuard: { ledger: emptyLedger(1), estimatedCostUsd: 0.05, runId: "r2", category: "v", persist },
      }),
    ).rejects.toBeInstanceOf(DecisionError);
    expect(persisted.at(-1)?.spentUsd).toBeCloseTo(0.013, 6);

    const badJudgeRoute = makeFakeRoute({
      answer: {
        kind: "boolean",
        questionId: BOOLEAN_QUESTION.id,
        answer: "yes",
        probabilityYes: 0.2,
        confidence: 0.8,
        evidenceIds: [],
      },
      metadata: makeMetadata(0.014),
    });
    await expect(
      scoreDecisionJudge({
        request: { question: BOOLEAN_QUESTION, evidence: [], signal: new AbortController().signal, timeoutMs: 1000 },
        route: badJudgeRoute,
        spendGuard: { ledger: emptyLedger(1), estimatedCostUsd: 0.05, runId: "r3", category: "j", persist },
      }),
    ).rejects.toBeInstanceOf(DecisionError);
    expect(persisted.at(-1)?.spentUsd).toBeCloseTo(0.014, 6);
  });

  it("enforces positive estimate, exact remaining boundary, zero actual cost, sequential accumulation, and reservation persistence on throw", async () => {
    const okRoute = makeFakeRoute({
      answer: {
        kind: "boolean",
        questionId: BOOLEAN_QUESTION.id,
        answer: "yes",
        probabilityYes: 0.9,
        confidence: 0.9,
        evidenceIds: [],
      },
      metadata: makeMetadata(0),
    });

    for (const badEstimate of [0, -0.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        callWithSpendGuard(okRoute, { question: BOOLEAN_QUESTION, evidence: [], signal: new AbortController().signal, timeoutMs: 1000 }, {
          ledger: emptyLedger(1),
          estimatedCostUsd: badEstimate,
          runId: "bad",
          category: "j",
        }),
      ).rejects.toThrow(/Invalid estimatedCostUsd/);
    }

    const exact = await callWithSpendGuard(
      okRoute,
      { question: BOOLEAN_QUESTION, evidence: [], signal: new AbortController().signal, timeoutMs: 1000 },
      { ledger: emptyLedger(0.05), estimatedCostUsd: 0.05, runId: "exact", category: "j" },
    );
    expect(exact.recordedCostUsd).toBe(0);
    expect(exact.ledger.spentUsd).toBe(0);
    expect(exact.ledger.runs[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    const paidRoute = makeFakeRoute({
      answer: {
        kind: "boolean",
        questionId: BOOLEAN_QUESTION.id,
        answer: "yes",
        probabilityYes: 0.9,
        confidence: 0.9,
        evidenceIds: [],
      },
      metadata: makeMetadata(0.03),
    });
    const first = await callWithSpendGuard(
      paidRoute,
      { question: BOOLEAN_QUESTION, evidence: [], signal: new AbortController().signal, timeoutMs: 1000 },
      { ledger: emptyLedger(0.05), estimatedCostUsd: 0.03, runId: "seq-1", category: "j" },
    );
    await expect(
      callWithSpendGuard(
        paidRoute,
        { question: BOOLEAN_QUESTION, evidence: [], signal: new AbortController().signal, timeoutMs: 1000 },
        { ledger: first.ledger, estimatedCostUsd: 0.03, runId: "seq-2", category: "j" },
      ),
    ).rejects.toBeInstanceOf(BudgetExceededError);

    const snapshots: LedgerState[] = [];
    const failingRoute: ModelRoute<DecisionRequest, DecisionOutput> = {
      model: "openai/gpt-5-mini",
      async call(): Promise<DecisionOutput> {
        throw new Error("provider timeout");
      },
    };
    await expect(
      callWithSpendGuard(
        failingRoute,
        { question: BOOLEAN_QUESTION, evidence: [], signal: new AbortController().signal, timeoutMs: 1000 },
        {
          ledger: emptyLedger(1),
          estimatedCostUsd: 0.07,
          runId: "fail",
          category: "j",
          persist: (state) => snapshots.push(state),
        },
      ),
    ).rejects.toThrow("provider timeout");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.spentUsd).toBeCloseTo(0.07, 6);
  });

  it("rejects mismatched answer kinds and missing custom supported probability key", async () => {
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
        probabilities: { supported: 0.1, contradicted: 0.8, insufficient_evidence: 0.1 },
        confidence: 0.8,
        evidenceIds: [],
      },
      metadata: makeMetadata(0.01),
    });
    await expect(
      scoreVerificationGate({
        request: { question: SCORE_QUESTION, evidence: [], signal: new AbortController().signal, timeoutMs: 1000 },
        supportedKey: "custom_key",
        route: missingKeyRoute,
        spendGuard: { ledger: emptyLedger(1), estimatedCostUsd: 0.01, runId: "r", category: "v" },
      }),
    ).rejects.toThrow(/missing probability for "custom_key"/);
  });
});

describe("auditPerceptionDisabledState", () => {
  it("counts exhaustive unlabeled disabled elements, ignores unlabeled enabled elements, and tracks missing enabled elements", () => {
    const report = auditPerceptionDisabledState([
      {
        screenId: "exhaustive-1",
        exhaustive: true,
        elements: [
          makeElement("e1", true),
          makeElement("e2", true),
          makeElement("e3", false),
          makeElement("e4", true),
          makeElement("e5", false),
        ],
        groundTruth: [
          { elementId: "e1", disabled: true },
          { elementId: "e2", disabled: false },
          { elementId: "e3", disabled: false },
          { elementId: "missing-disabled", disabled: true },
          { elementId: "missing-enabled", disabled: false },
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
    expect(report.missingCount).toBe(2);
    expect(report.precision).toBeCloseTo(1 / 3, 6);
    expect(report.recall).toBeCloseTo(1 / 3, 6);
    expect(report.falseFlags).toEqual([
      { screenId: "exhaustive-1", elementId: "e2", reason: "predicted_disabled_on_enabled" },
      { screenId: "exhaustive-1", elementId: "e4", reason: "unlabeled_disabled_on_exhaustive_screen" },
    ]);
  });

  it("rejects duplicate element.id and duplicate truth.elementId, and handles empty screens", () => {
    expect(() =>
      auditPerceptionDisabledState([
        {
          screenId: "dup-el",
          exhaustive: true,
          elements: [makeElement("e1", true), makeElement("e1", false)],
          groundTruth: [],
        },
      ]),
    ).toThrow(/Duplicate element id "e1"/);

    expect(() =>
      auditPerceptionDisabledState([
        {
          screenId: "dup-gt",
          exhaustive: true,
          elements: [makeElement("e1", true)],
          groundTruth: [
            { elementId: "e1", disabled: true },
            { elementId: "e1", disabled: false },
          ],
        },
      ]),
    ).toThrow(/Duplicate ground truth elementId "e1"/);

    const empty = auditPerceptionDisabledState([]);
    expect(empty.tp).toBe(0);
    expect(empty.precision).toBeNull();
    expect(empty.recall).toBeNull();
    expect(empty.screens).toEqual([]);
  });
});
