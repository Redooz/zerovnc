import type { ToolResult } from "./contract.ts";
import type { ConditionLevel, ConditionResult } from "./run-state.ts";
import { deadlineRefusal, MIN_ACTION_BUDGET_MS, okResult, remainingMs, type DesktopToolDeps } from "./tool-guards.ts";

export async function observeNow(deps: DesktopToolDeps): Promise<ToolResult> {
  if (remainingMs(deps) < MIN_ACTION_BUDGET_MS) return deadlineRefusal();
  const screenshot = await deps.executor.observe();
  const outcome = await deps.perception.perceive({ taskId: deps.taskId, screenshot, signal: deps.signal });
  if (outcome.status === "abstained") {
    deps.state.observation = null;
    return { status: "failed", message: `the screen could not be read (${outcome.reason}); observe_screen again or wait` };
  }
  deps.state.setObservation(outcome.observation);
  const visible = outcome.observation.elements.filter((element) => element.visible).length;
  return okResult(`observed the screen: ${visible} visible elements`, { observation_id: outcome.observation.id, visible_elements: visible });
}

export async function verifyNow(deps: DesktopToolDeps): Promise<ToolResult> {
  const plan = deps.state.plan;
  if (plan === null) return { status: "refused", message: "no plan is recorded: call set_plan first" };
  if (remainingMs(deps) < MIN_ACTION_BUDGET_MS) return deadlineRefusal();
  const shot = await deps.executor.observe();
  const outcome = await deps.perception.perceive({ taskId: deps.taskId, screenshot: shot, signal: deps.signal });
  if (outcome.status === "abstained") {
    deps.state.observation = null;
    return { status: "failed", message: `verification could not read the screen (${outcome.reason})` };
  }
  deps.state.setObservation(outcome.observation);
  const results: ConditionResult[] = [];
  for (const condition of plan.completionConditions) {
    const scored = await deps.grounding.scoreTransition({ observation: outcome.observation, expectation: condition, signal: deps.signal });
    const level: ConditionLevel = scored.status === "scored" ? (scored.level as ConditionLevel) : "insufficient_evidence";
    results.push({ condition, level });
  }
  deps.state.verification = {
    observationId: outcome.observation.id,
    inputVersion: deps.state.inputVersion,
    planVersion: deps.state.planVersion,
    results,
  };
  const lines = results.map((r) => `- ${r.condition}: ${r.level}`).join("\n");
  return okResult(`verification evidence from observation ${outcome.observation.id}:\n${lines}`, { results });
}
