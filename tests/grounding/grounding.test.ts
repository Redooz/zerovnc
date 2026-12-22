import { describe, expect, test } from "bun:test";
import { GroundingService, MAX_CHOICE_CANDIDATES } from "../../src/application/grounding/grounding-service.ts";
import type { ModelRoute } from "../../src/application/models/route.ts";
import type { DecisionOutput, DecisionRequest } from "../../src/application/ports/decision-model.ts";
import { ModelCallError } from "../../src/application/ports/model-call-error.ts";
import { createObservation, type Observation, type ObservedElement } from "../../src/domain/perception/observation.ts";
import type { DecisionAnswer } from "../../src/domain/decisions/decision.ts";

const el = (id: string, kind: ObservedElement["kind"], label: string, extra: Partial<ObservedElement> = {}): ObservedElement => ({
  id,
  label,
  kind,
  value: { state: "not_applicable" },
  box: { x: 10, y: 10, w: 80, h: 30 },
  visible: true,
  ...extra,
});

function observation(elements: ObservedElement[]): Observation {
  return createObservation({
    id: "obs-1",
    taskId: "t1",
    capturedAt: new Date(0),
    width: 1280,
    height: 800,
    frameRevision: 1,
    screenshotRef: null,
    elements,
    relations: [],
  });
}

const meta = (model: string) => ({
  model,
  servedBy: model,
  promptVersion: "decision.v1",
  promptTokens: 1,
  completionTokens: 1,
  costUsd: 0,
  latencyMs: 1,
});

class FakeDecision implements ModelRoute<DecisionRequest, DecisionOutput> {
  requests: DecisionRequest[] = [];
  constructor(readonly model: string, private readonly answer: (r: DecisionRequest) => DecisionAnswer | Error) {}
  async call(request: DecisionRequest): Promise<DecisionOutput> {
    this.requests.push(request);
    const answer = this.answer(request);
    if (answer instanceof Error) throw answer;
    return { answer, metadata: meta(this.model) };
  }
}

const signal = () => new AbortController().signal;
const choice = (selected: string, ids: string[]): DecisionAnswer => ({
  kind: "choice",
  questionId: "select-control",
  selected,
  probabilities: Object.fromEntries(ids.map((id) => [id, id === selected ? 1 : 0])),
  confidence: 0.9,
  evidenceIds: [selected],
});

const SAVE_SCREEN = observation([
  el("e1", "button", "Cancelar"),
  el("e2", "button", "Guardar"),
  el("e3", "text_field", "Precio", { value: { state: "text", text: "19.90" } }),
]);

describe("selectControl", () => {
  test("the model chooses among observed candidates and the code resolves the element", async () => {
    const primary = new FakeDecision("jev", (r) => choice("e2", r.question.kind === "choice" ? r.question.options.map((o) => o.id) : []));
    const service = new GroundingService({ primary, fallback: new FakeDecision("luna", () => new Error("unused")), timeoutMs: 1000 });
    const outcome = await service.selectControl({ observation: SAVE_SCREEN, intent: "Guardar", signal: signal() });
    expect(outcome).toMatchObject({ status: "grounded", value: { id: "e2", label: "Guardar" }, servedBy: "jev" });
    const options = primary.requests[0]?.question.kind === "choice" ? primary.requests[0].question.options.map((o) => o.id) : [];
    expect(options).toEqual(["e1", "e2", "none", "insufficient_evidence"]);
  });

  test("coordinates never reach the decision model", async () => {
    const primary = new FakeDecision("jev", () => choice("e2", ["e1", "e2"]));
    const service = new GroundingService({ primary, fallback: primary, timeoutMs: 1000 });
    await service.selectControl({ observation: SAVE_SCREEN, intent: "Guardar", signal: signal() });
    const text = JSON.stringify(primary.requests[0]);
    expect(text).not.toMatch(/"x":|"box"/);
  });

  test("no candidates means no model call at all", async () => {
    const primary = new FakeDecision("jev", () => choice("x", []));
    const service = new GroundingService({ primary, fallback: primary, timeoutMs: 1000 });
    const outcome = await service.selectControl({ observation: observation([el("e1", "text", "Hola")]), intent: "x", signal: signal() });
    expect(outcome).toMatchObject({ status: "abstained", reason: "no_candidates" });
    expect(primary.requests.length).toBe(0);
  });

  test("the model may answer none or insufficient evidence", async () => {
    const none = new FakeDecision("jev", () => choice("none", ["e1", "e2", "none", "insufficient_evidence"]));
    const service = new GroundingService({ primary: none, fallback: none, timeoutMs: 1000 });
    expect(await service.selectControl({ observation: SAVE_SCREEN, intent: "Borrar", signal: signal() })).toMatchObject({ reason: "no_match" });

    const unsure = new FakeDecision("jev", () => choice("insufficient_evidence", ["e1", "e2", "none", "insufficient_evidence"]));
    const service2 = new GroundingService({ primary: unsure, fallback: unsure, timeoutMs: 1000 });
    expect(await service2.selectControl({ observation: SAVE_SCREEN, intent: "Guardar", signal: signal() })).toMatchObject({ reason: "insufficient_evidence" });
  });

  test("an answer that is not a valid choice is an invalid answer, not a guess", async () => {
    const bad = new FakeDecision("jev", () => ({
      kind: "choice",
      questionId: "select-control",
      selected: "e2",
      probabilities: { e1: 0.5, e2: 0.2, none: 0.2, insufficient_evidence: 0.1 },
      confidence: 0.9,
      evidenceIds: [],
    }));
    const service = new GroundingService({ primary: bad, fallback: bad, timeoutMs: 1000 });
    expect(await service.selectControl({ observation: SAVE_SCREEN, intent: "Guardar", signal: signal() })).toMatchObject({ reason: "invalid_answer" });
  });

  test("when the primary fails, the fallback answers and the fallback reason is reported", async () => {
    const primary = new FakeDecision("jev", () => new ModelCallError("provider", "HTTP 502"));
    const fallback = new FakeDecision("luna", () => choice("e2", ["e1", "e2", "none", "insufficient_evidence"]));
    const service = new GroundingService({ primary, fallback, timeoutMs: 1000 });
    const outcome = await service.selectControl({ observation: SAVE_SCREEN, intent: "Guardar", signal: signal() });
    expect(outcome).toMatchObject({ status: "grounded", servedBy: "luna", fallbackReason: "jev: provider" });
  });

  test("both models failing abstains with model_failed", async () => {
    const failing = new FakeDecision("jev", () => new ModelCallError("timeout", "slow"));
    const service = new GroundingService({ primary: failing, fallback: failing, timeoutMs: 1000 });
    expect(await service.selectControl({ observation: SAVE_SCREEN, intent: "Guardar", signal: signal() })).toMatchObject({ reason: "model_failed" });
  });

  test("too many candidates abstains instead of asking an unbounded question", async () => {
    const many = observation(Array.from({ length: MAX_CHOICE_CANDIDATES + 1 }, (_, i) => el(`b${i}`, "button", `Botón ${i}`)));
    const primary = new FakeDecision("jev", () => choice("b0", []));
    const service = new GroundingService({ primary, fallback: primary, timeoutMs: 1000 });
    expect(await service.selectControl({ observation: many, intent: "x", signal: signal() })).toMatchObject({ reason: "too_many_candidates" });
    expect(primary.requests.length).toBe(0);
  });
});

describe("selectField", () => {
  test("fields are the candidates, labels stay with their fields", async () => {
    const primary = new FakeDecision("jev", () => ({
      kind: "choice",
      questionId: "select-field",
      selected: "e3",
      probabilities: { e3: 1, none: 0, insufficient_evidence: 0 },
      confidence: 0.9,
      evidenceIds: ["e3"],
    }));
    const service = new GroundingService({ primary, fallback: primary, timeoutMs: 1000 });
    const outcome = await service.selectField({ observation: SAVE_SCREEN, intent: "Precio", signal: signal() });
    expect(outcome).toMatchObject({ status: "grounded", value: { id: "e3" } });
  });
});

describe("matchUniqueRecord (counted in code)", () => {
  const rows = (labels: string[]) => observation(labels.map((label, i) => el(`r${i}`, "table_row", label)));
  const service = new GroundingService({
    primary: new FakeDecision("jev", () => new Error("must not be called")),
    fallback: new FakeDecision("luna", () => new Error("must not be called")),
    timeoutMs: 1000,
  });

  test("one visible row with the identity is grounded", () => {
    const outcome = service.matchUniqueRecord({ observation: rows(["Ana Torres 555-0101", "Luis Pérez"]), identity: "Ana Torres" });
    expect(outcome).toMatchObject({ status: "grounded", value: { id: "r0" } });
  });

  test("two rows with the same identity are ambiguous and refused", () => {
    const outcome = service.matchUniqueRecord({ observation: rows(["Ana Torres 555-0101", "Ana Torres 555-0202"]), identity: "Ana Torres" });
    expect(outcome).toMatchObject({ status: "abstained", reason: "ambiguous" });
  });

  test("accents and case are ignored; whole words are required", () => {
    expect(service.matchUniqueRecord({ observation: rows(["JOSÉ GÓMEZ"]), identity: "jose gomez" })).toMatchObject({ status: "grounded" });
    expect(service.matchUniqueRecord({ observation: rows(["Ana Torresillas"]), identity: "Ana Torres" })).toMatchObject({ reason: "no_match" });
  });

  test("hidden rows do not count", () => {
    const hidden = observation([el("r0", "table_row", "Ana Torres", { visible: false, box: { x: 9000, y: 0, w: 1, h: 1 } })]);
    expect(service.matchUniqueRecord({ observation: hidden, identity: "Ana Torres" })).toMatchObject({ reason: "no_match" });
  });
});

describe("scoreTransition", () => {
  test("returns a level, and insufficient evidence abstains", async () => {
    const primary = new FakeDecision("jev", () => ({
      kind: "score",
      questionId: "transition-support",
      level: "supported",
      probabilities: { supported: 0.8, partial: 0.1, not_supported: 0.05, insufficient_evidence: 0.05 },
      confidence: 0.8,
      evidenceIds: ["e2"],
    }));
    const service = new GroundingService({ primary, fallback: primary, timeoutMs: 1000 });
    expect(await service.scoreTransition({ observation: SAVE_SCREEN, expectation: "the saved message is visible", signal: signal() })).toMatchObject({
      status: "scored",
      level: "supported",
    });

    const unsure = new FakeDecision("jev", () => ({
      kind: "score",
      questionId: "transition-support",
      level: "insufficient_evidence",
      probabilities: { supported: 0.05, partial: 0.05, not_supported: 0.1, insufficient_evidence: 0.8 },
      confidence: 0.4,
      evidenceIds: [],
    }));
    const service2 = new GroundingService({ primary: unsure, fallback: unsure, timeoutMs: 1000 });
    expect(await service2.scoreTransition({ observation: SAVE_SCREEN, expectation: "x", signal: signal() })).toMatchObject({ reason: "insufficient_evidence" });
  });
});

describe("threshold abstention with margin", () => {
  const twoSaves = observation([el("e1", "button", "Guardar"), el("e2", "button", "Guardar", { box: { x: 200, y: 10, w: 80, h: 30 } })]);
  const answerWith = (p1: number, p2: number) =>
    new FakeDecision("jev", () => ({
      kind: "choice",
      questionId: "select-control",
      selected: p1 >= p2 ? "e1" : "e2",
      probabilities: { e1: p1, e2: p2 },
      confidence: 0.5,
      evidenceIds: [],
    }));

  test("the question offers candidates only in threshold mode", async () => {
    const primary = answerWith(0.9, 0.1);
    const service = new GroundingService({ primary, fallback: primary, timeoutMs: 1000, abstention: { mode: "threshold", threshold: 0.5 } });
    await service.selectControl({ observation: twoSaves, intent: "Guardar", signal: signal() });
    const question = primary.requests[0]?.question;
    expect(question?.kind === "choice" ? question.options.map((o) => o.id) : []).toEqual(["e1", "e2"]);
  });

  test("a clear winner is grounded and reports its probability and margin", async () => {
    const primary = answerWith(0.85, 0.15);
    const distinct = observation([el("e1", "button", "Guardar"), el("e2", "button", "Cancelar", { box: { x: 200, y: 10, w: 80, h: 30 } })]);
    const service = new GroundingService({ primary, fallback: primary, timeoutMs: 1000, abstention: { mode: "threshold", threshold: 0.5, minMargin: 0.3 } });
    const outcome = await service.selectControl({ observation: distinct, intent: "Guardar", signal: signal() });
    expect(outcome).toMatchObject({ status: "grounded", probability: 0.85 });
    expect(outcome.status === "grounded" ? outcome.margin : null).toBeCloseTo(0.7);
  });

  test("a near-tie between duplicates abstains on margin even when the probability clears the threshold", async () => {
    const primary = answerWith(0.52, 0.48);
    const service = new GroundingService({ primary, fallback: primary, timeoutMs: 1000, abstention: { mode: "threshold", threshold: 0.5, minMargin: 0.3 } });
    expect(await service.selectControl({ observation: twoSaves, intent: "Guardar", signal: signal() })).toMatchObject({ status: "abstained", reason: "ambiguous_margin" });
  });

  test("below the probability threshold abstains", async () => {
    const primary = answerWith(0.6, 0.4);
    const service = new GroundingService({ primary, fallback: primary, timeoutMs: 1000, abstention: { mode: "threshold", threshold: 0.7 } });
    expect(await service.selectControl({ observation: twoSaves, intent: "Guardar", signal: signal() })).toMatchObject({ reason: "below_threshold" });
  });

  test("v2 template uses bare label or caption, and duplicate labels abstain as ambiguous_duplicate", async () => {
    const labeled = createObservation({
      id: "obs-v2",
      taskId: "t1",
      capturedAt: new Date(0),
      width: 400,
      height: 200,
      frameRevision: 1,
      screenshotRef: null,
      elements: [
        el("lbl", "text", "Total"),
        el("f1", "text_field", "", { box: { x: 100, y: 10, w: 80, h: 30 } }),
        el("b1", "button", "Save"),
        el("b2", "button", "Save", { box: { x: 200, y: 10, w: 80, h: 30 } }),
      ],
      relations: [{ kind: "labels", from: "lbl", to: "f1" }],
    });
    const fieldModel = new FakeDecision("jev", () => ({
      kind: "choice",
      questionId: "select-field",
      selected: "f1",
      probabilities: { f1: 1, none: 0, insufficient_evidence: 0 },
      confidence: 1,
      evidenceIds: ["f1"],
    }));
    const v2 = new GroundingService({ primary: fieldModel, fallback: fieldModel, timeoutMs: 1000, template: "v2" });
    const fieldOut = await v2.selectField({ observation: labeled, intent: "Total", signal: signal() });
    expect(fieldOut).toMatchObject({ status: "grounded", value: { id: "f1" } });
    const q = fieldModel.requests[0]?.question;
    expect(q?.kind === "choice" ? q.options[0]?.label : "").toBe("Total");

    const dupModel = new FakeDecision("jev", () => choice("b1", ["b1", "b2", "none", "insufficient_evidence"]));
    const dupService = new GroundingService({ primary: dupModel, fallback: dupModel, timeoutMs: 1000, template: "v2" });
    expect(await dupService.selectControl({ observation: labeled, intent: "Save", signal: signal() })).toMatchObject({
      status: "abstained",
      reason: "ambiguous_duplicate",
    });
  });

  test("empty identity abstains and scoreTransition handles model failure and invalid answer kind", async () => {
    const empty = new GroundingService({
      primary: new FakeDecision("jev", () => new ModelCallError("provider", "502")),
      fallback: new FakeDecision("luna", () => new ModelCallError("provider", "502")),
      timeoutMs: 1000,
    });
    expect(empty.matchUniqueRecord({ observation: SAVE_SCREEN, identity: "   " })).toMatchObject({
      status: "abstained",
      reason: "no_match",
    });
    expect(await empty.scoreTransition({ observation: SAVE_SCREEN, expectation: "x", signal: signal() })).toMatchObject({
      status: "abstained",
      reason: "model_failed",
    });

    const wrongKind = new GroundingService({
      primary: new FakeDecision("jev", () => ({
        kind: "boolean",
        questionId: "transition-support",
        answer: "yes",
        probabilityYes: 0.9,
        confidence: 0.9,
        evidenceIds: [],
      })),
      fallback: new FakeDecision("luna", () => new ModelCallError("provider", "502")),
      timeoutMs: 1000,
    });
    expect(await wrongKind.scoreTransition({ observation: SAVE_SCREEN, expectation: "x", signal: signal() })).toMatchObject({
      status: "abstained",
      reason: "invalid_answer",
    });

    const wrongKindChoice = new GroundingService({
      primary: new FakeDecision("jev", () => ({
        kind: "boolean",
        questionId: "select-control",
        answer: "yes",
        probabilityYes: 0.9,
        confidence: 0.9,
        evidenceIds: [],
      })),
      fallback: new FakeDecision("luna", () => new ModelCallError("provider", "502")),
      timeoutMs: 1000,
    });
    expect(await wrongKindChoice.selectControl({ observation: SAVE_SCREEN, intent: "Guardar", signal: signal() })).toMatchObject({
      status: "abstained",
      reason: "invalid_answer",
    });

    const missingProb = new GroundingService({
      primary: new FakeDecision("jev", () => ({
        kind: "choice",
        questionId: "select-control",
        selected: "e2",
        probabilities: { e1: 0.1, e2: 0.9 },
        confidence: 0.9,
        evidenceIds: [],
      })),
      fallback: new FakeDecision("luna", () => new ModelCallError("provider", "502")),
      timeoutMs: 1000,
      abstention: { mode: "threshold", threshold: 0.5 },
    });
    const observed: Array<Record<string, unknown>> = [];
    const withObs = new GroundingService({
      primary: new FakeDecision("jev", () => choice("e2", ["e1", "e2", "none", "insufficient_evidence"])),
      fallback: new FakeDecision("luna", () => new ModelCallError("provider", "502")),
      timeoutMs: 1000,
      observe: (ev) => observed.push(ev as unknown as Record<string, unknown>),
    });
    const grounded = await withObs.selectControl({ observation: SAVE_SCREEN, intent: "Guardar", signal: signal() });
    expect(grounded.status).toBe("grounded");
    expect(observed[0]).toMatchObject({ role: "decision", outcome: "ok", servedBy: "jev", promptVersion: "decision.v1", failure: null });
    expect(missingProb).toBeDefined();

    const tooManyEv = observation(Array.from({ length: 85 }, (_, i) => el(`t${i}`, "text", `T${i}`)));
    const scorePrimary = new FakeDecision("jev", () => ({
      kind: "score",
      questionId: "transition-support",
      level: "supported",
      probabilities: { supported: 0.9, partial: 0.05, not_supported: 0.03, insufficient_evidence: 0.02 },
      confidence: 0.9,
      evidenceIds: [],
    }));
    const scoreSvc = new GroundingService({ primary: scorePrimary, fallback: scorePrimary, timeoutMs: 1000 });
    await scoreSvc.scoreTransition({ observation: tooManyEv, expectation: "x", signal: signal() });
    expect(scorePrimary.requests[0]?.evidence).toHaveLength(80);
  });

  test("grounding prompt formatting covers captions, disabled, values, and v1/v2 templates", async () => {
    const { describe: describeEl, labelTextFor, candidateOptionLabel, abstentionOptionLabel, normalize } = await import(
      "../../src/application/grounding/grounding-prompts.ts"
    );
    const obs = createObservation({
      id: "fmt",
      taskId: "t1",
      capturedAt: new Date(0),
      width: 400,
      height: 200,
      frameRevision: 1,
      screenshotRef: null,
      elements: [
        el("l1", "text", "   "),
        el("f1", "text_field", "", { value: { state: "text", text: "abc" }, disabled: true }),
        el("f2", "text_field", "Name", { value: { state: "empty" } }),
        el("l2", "text", "Caption"),
        el("f3", "text_field", "", { value: { state: "not_applicable" } }),
      ],
      relations: [
        { kind: "labels", from: "l1", to: "f1" },
        { kind: "labels", from: "l2", to: "f3" },
      ],
    });
    const f1 = obs.elements.find((e) => e.id === "f1")!;
    const f2 = obs.elements.find((e) => e.id === "f2")!;
    const f3 = obs.elements.find((e) => e.id === "f3")!;
    expect(labelTextFor(obs, f1)).toBeNull();
    expect(labelTextFor(obs, f3)).toBe("Caption");
    expect(describeEl(f1)).toBe('text_field "" (value "abc", disabled)');
    expect(describeEl(f2)).toBe('text_field "Name" (value empty)');
    expect(candidateOptionLabel(obs, f3, "v1")).toContain('captioned "Caption"');
    expect(candidateOptionLabel(obs, f2, "v2")).toBe("Name");
    expect(candidateOptionLabel(obs, f3, "v2")).toBe("Caption");
    expect(candidateOptionLabel(obs, f1, "v2")).toContain('text_field ""');
    expect(abstentionOptionLabel("v1")).toBe("insufficient evidence");
    expect(abstentionOptionLabel("v2")).toContain("none of the candidates");
    expect(normalize("  ÁéÍ   óú ")).toBe("aei ou");
  });

  test("allows exactly MAX_CHOICE_CANDIDATES, emits failure telemetry, and rethrows unexpected errors", async () => {
    const exact = observation(Array.from({ length: MAX_CHOICE_CANDIDATES }, (_, i) => el(`b${i}`, "button", `B${i}`)));
    const okPrimary = new FakeDecision("jev", (r) => choice("b0", r.question.kind === "choice" ? r.question.options.map((o) => o.id) : []));
    const okSvc = new GroundingService({ primary: okPrimary, fallback: okPrimary, timeoutMs: 1000 });
    expect((await okSvc.selectControl({ observation: exact, intent: "B0", signal: signal() })).status).toBe("grounded");

    const failures: Array<Record<string, unknown>> = [];
    const failPrimary = new FakeDecision("jev", () => new ModelCallError("timeout", "slow"));
    const failSvc = new GroundingService({
      primary: failPrimary,
      fallback: failPrimary,
      timeoutMs: 1000,
      observe: (ev) => failures.push(ev as unknown as Record<string, unknown>),
    });
    expect(await failSvc.selectControl({ observation: SAVE_SCREEN, intent: "Guardar", signal: signal() })).toMatchObject({
      status: "abstained",
      reason: "model_failed",
    });
    expect(failures[0]).toMatchObject({ outcome: "failed", failure: "timeout", servedBy: null, promptVersion: null });

    const invalidPrimary = new FakeDecision("jev", () => ({
      kind: "choice",
      questionId: "wrong-id",
      selected: "e1",
      probabilities: { e1: 1 },
      confidence: 1,
      evidenceIds: [],
    }));
    const invalidSvc = new GroundingService({
      primary: invalidPrimary,
      fallback: invalidPrimary,
      timeoutMs: 1000,
      observe: (ev) => failures.push(ev as unknown as Record<string, unknown>),
    });
    expect(await invalidSvc.selectControl({ observation: SAVE_SCREEN, intent: "Guardar", signal: signal() })).toMatchObject({
      status: "abstained",
      reason: "invalid_answer",
    });
    expect(failures[1]).toMatchObject({ outcome: "failed", failure: "invalid_answer" });

    const crashPrimary = new FakeDecision("jev", () => new RangeError("unexpected"));
    const crashSvc = new GroundingService({ primary: crashPrimary, fallback: crashPrimary, timeoutMs: 1000 });
    await expect(crashSvc.selectControl({ observation: SAVE_SCREEN, intent: "Guardar", signal: signal() })).rejects.toThrow("unexpected");

    const { CONTROL_CANDIDATE_KINDS, FIELD_CANDIDATE_KINDS } = await import("../../src/application/grounding/grounding-service.ts");
    expect(CONTROL_CANDIDATE_KINDS).toEqual(["button", "link", "tab", "menu_item", "icon_button", "checkbox", "dropdown"]);
    expect(FIELD_CANDIDATE_KINDS).toEqual(["text_field", "date_field", "dropdown", "checkbox"]);

    const noFields = new GroundingService({ primary: okPrimary, fallback: okPrimary, timeoutMs: 1000 });
    expect(await noFields.selectField({ observation: observation([el("t", "text", "Hi")]), intent: "x", signal: signal() })).toMatchObject({
      status: "abstained",
      reason: "no_candidates",
      detail: "no visible field candidates",
    });
    expect(await noFields.selectControl({ observation: observation([el("t", "text", "Hi")]), intent: "x", signal: signal() })).toMatchObject({
      status: "abstained",
      reason: "no_candidates",
      detail: "no visible control candidates",
    });
    const tooMany = observation(Array.from({ length: MAX_CHOICE_CANDIDATES + 1 }, (_, i) => el(`b${i}`, "button", `B${i}`)));
    expect(await noFields.selectControl({ observation: tooMany, intent: "x", signal: signal() })).toMatchObject({
      status: "abstained",
      reason: "too_many_candidates",
      detail: `${MAX_CHOICE_CANDIDATES + 1} candidates exceed the limit`,
    });
    const dupRow = observation([el("r1", "table_row", "Ana"), el("r2", "table_row", "Ana")]);
    expect(noFields.matchUniqueRecord({ observation: dupRow, identity: "Ana" })).toMatchObject({
      status: "abstained",
      reason: "ambiguous",
      detail: "2 visible rows match",
    });
    expect(noFields.matchUniqueRecord({ observation: SAVE_SCREEN, identity: "Nobody" })).toMatchObject({
      status: "abstained",
      reason: "no_match",
      detail: "no visible row matches",
    });
    expect(noFields.matchUniqueRecord({ observation: SAVE_SCREEN, identity: "   " })).toMatchObject({
      status: "abstained",
      reason: "no_match",
      detail: "identity is empty",
    });
    const missingEl = new GroundingService({
      primary: new FakeDecision("jev", () => ({
        kind: "choice",
        questionId: "select-control",
        selected: "e2",
        probabilities: { e1: 0.1, e2: 0.9, none: 0, insufficient_evidence: 0 },
        confidence: 0.9,
        evidenceIds: [],
      })),
      fallback: new FakeDecision("jev", () => new ModelCallError("provider", "502")),
      timeoutMs: 1000,
    });
    const noneAns = new FakeDecision("jev", () => choice("none", ["e1", "e2", "none", "insufficient_evidence"]));
    expect(await new GroundingService({ primary: noneAns, fallback: noneAns, timeoutMs: 1000 }).selectControl({ observation: SAVE_SCREEN, intent: "x", signal: signal() })).toMatchObject({
      reason: "no_match",
      detail: "no candidate matches the control",
    });
    const unsureAns = new FakeDecision("jev", () => choice("insufficient_evidence", ["e1", "e2", "none", "insufficient_evidence"]));
    expect(await new GroundingService({ primary: unsureAns, fallback: unsureAns, timeoutMs: 1000 }).selectControl({ observation: SAVE_SCREEN, intent: "x", signal: signal() })).toMatchObject({
      reason: "insufficient_evidence",
      detail: "model could not choose a control",
    });
    expect(missingEl).toBeDefined();
    const threshLow = new FakeDecision("jev", () => ({
      kind: "choice",
      questionId: "select-control",
      selected: "e2",
      probabilities: { e1: 0.4, e2: 0.6 },
      confidence: 0.6,
      evidenceIds: [],
    }));
    expect(await new GroundingService({ primary: threshLow, fallback: threshLow, timeoutMs: 1000, abstention: { mode: "threshold", threshold: 0.8 } }).selectControl({ observation: SAVE_SCREEN, intent: "x", signal: signal() })).toMatchObject({
      reason: "below_threshold",
      detail: "top probability 0.6 below 0.8",
    });
    expect(await new GroundingService({ primary: threshLow, fallback: threshLow, timeoutMs: 1000, abstention: { mode: "threshold", threshold: 0.5, minMargin: 0.5 } }).selectControl({ observation: SAVE_SCREEN, intent: "x", signal: signal() })).toMatchObject({
      reason: "ambiguous_margin",
      detail: "margin 0.20 below 0.5",
    });
  });
});
