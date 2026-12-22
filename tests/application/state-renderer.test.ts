import { describe, expect, test } from "bun:test";
import { nextStepAfterVerification, renderState } from "../../src/application/agent/agent-loop.ts";
import { TaskRunState } from "../../src/application/tools/run-state.ts";
import type { Observation } from "../../src/domain/perception/observation.ts";

function makeObservation(elements: Observation["elements"]): Observation {
  return {
    id: "obs-1",
    taskId: "t1",
    capturedAt: new Date(0),
    width: 100,
    height: 100,
    frameRevision: 1,
    screenshotRef: null,
    elements,
    relations: [],
  };
}

describe("renderState", () => {
  test("clamps negative remaining time, shows empty plan/observation/blocker, and omits notes when unmatched", () => {
    const state = new TaskRunState();
    state.startScreenKey = "k-a";
    const text = renderState(state, -5_000, [
      { appKey: "app", screenKey: "k-other", steps: ['clicked "X"'], createdAt: new Date(0) },
    ]);
    expect(text).toContain("Time left: 0 s.");
    expect(text).not.toContain("Previously verified");
    expect(text).toContain("Plan: none yet. Call set_plan first.");
    expect(text).toContain("Observation: none or stale.");
    expect(text).toContain("Verification: not run yet.");
    expect(text).toContain("Blocker: none");
    expect(text).not.toContain("Recent tool results:");
    expect(text).toContain("Choose the next tool calls.");
  });

  test("renders plan, visible elements with values/disabled/truncation/cap, verification states, blocker, and last 10 progress items", () => {
    const state = new TaskRunState();
    state.startScreenKey = "k-a";
    state.setPlan({ goal: "Register", steps: [], completionConditions: ["Row shown"] });
    const longLabel = "L".repeat(140);
    const longValue = "V".repeat(140);
    const elements: Observation["elements"] = [
      { id: "e1", kind: "text_field", label: longLabel, value: { state: "text", text: longValue }, box: { x: 0, y: 0, w: 10, h: 10 }, visible: true, disabled: true },
      { id: "e2", kind: "text_field", label: "Empty", value: { state: "empty" }, box: { x: 0, y: 10, w: 10, h: 10 }, visible: true },
      { id: "e3", kind: "button", label: "Hidden", value: { state: "not_applicable" }, box: { x: 0, y: 20, w: 10, h: 10 }, visible: false },
      ...Array.from({ length: 85 }, (_, i) => ({
        id: `b${i}`,
        kind: "button" as const,
        label: `Btn ${i}`,
        value: { state: "not_applicable" as const },
        box: { x: 0, y: 0, w: 5, h: 5 },
        visible: true,
      })),
    ];
    state.setObservation(makeObservation(elements));
    state.blocker = "Ambiguous row";
    for (let i = 1; i <= 12; i++) {
      state.note({ tool: `tool_${i}`, status: "ok", message: i === 12 ? "M".repeat(220) : `msg ${i}` });
    }
    state.verification = {
      observationId: "obs-1",
      inputVersion: state.inputVersion,
      planVersion: state.planVersion,
      results: [{ condition: "Row shown", level: "supported" }],
    };

    const passed = renderState(state, 12_900, [
      { appKey: "app", screenKey: "k-a", steps: ['clicked "Save"'], createdAt: new Date(0) },
    ]);
    expect(passed).toContain("Time left: 12 s.");
    expect(passed).toContain("Previously verified");
    expect(passed).toContain("Plan goal: Register");
    expect(passed).toContain("- Row shown");
    expect(passed).toContain("Visible elements (80 shown):");
    expect(passed).not.toContain('"Hidden"');
    expect(passed).toContain(`${"L".repeat(117)}...`);
    expect(passed).toContain(`= "${"V".repeat(117)}..."`);
    expect(passed).toContain("(disabled)");
    expect(passed).toContain("(empty)");
    expect(passed).toContain("Verification: passed and current.");
    expect(passed).not.toContain("Next:");
    expect(passed).toContain("Blocker: Ambiguous row");
    expect(passed).not.toContain("tool_2:");
    expect(passed).toContain("tool_3:");
    expect(passed).toContain(`${"M".repeat(197)}...`);
    expect(nextStepAfterVerification(state)).toBeNull();

    state.verification = {
      observationId: "obs-1",
      inputVersion: state.inputVersion,
      planVersion: state.planVersion,
      results: [{ condition: "Row shown", level: "partial" }],
    };
    const openText = renderState(state, 1_000);
    expect(openText).toContain("not passed. Not supported: Row shown (partial).");
    expect(openText).toContain("Next: act to make the unsupported fact visible");

    state.recordInput();
    const staleInput = renderState(state, 1_000);
    expect(staleInput).toContain("Verification: stale:");
    expect(staleInput).toContain("Next: call verify_result again before finishing.");

    state.verification = {
      observationId: "obs-1",
      inputVersion: state.inputVersion,
      planVersion: state.planVersion + 1,
      results: [{ condition: "Row shown", level: "supported" }],
    };
    expect(nextStepAfterVerification(state)).toBe("call verify_result again before finishing.");
    expect(renderState(state, 1_000)).toContain("Verification: stale:");
  });
});
