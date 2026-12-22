import { z } from "zod";
import { keysymsForChord } from "../desktop/keysyms.ts";
import { ToolSet, type ToolDefinition, type ToolInvocationRecord, type ToolResult } from "./contract.ts";
import { observeNow, verifyNow } from "./observe-and-verify.ts";
import {
  centerOf,
  deadlineRefusal,
  disabledRefusal,
  groundingRefusal,
  guardActingTool,
  MAX_SCROLL_STEPS,
  OBSERVATION_RESERVE_MS,
  okResult,
  remainingMs,
  sendBatch,
  SUPPORTED_KEYS,
  WAIT_MAX_MS,
  WAIT_MIN_MS,
  withSubject,
  type DesktopToolDeps,
} from "./tool-guards.ts";

export { observeNow, verifyNow } from "./observe-and-verify.ts";
export {
  MAX_SCROLL_STEPS,
  MIN_ACTION_BUDGET_MS,
  OBSERVATION_RESERVE_MS,
  SUPPORTED_KEYS,
  WAIT_MAX_MS,
  WAIT_MIN_MS,
  type DesktopToolDeps,
} from "./tool-guards.ts";

export const DESKTOP_TOOLS_VERSION = "desktop-tools.v2";

export function createTaskToolSet(
  deps: DesktopToolDeps,
  hooks: { readonly now: () => number; readonly onInvocation: (record: ToolInvocationRecord) => void },
): ToolSet {
  return new ToolSet(createDesktopTools(deps), {
    now: hooks.now,
    onInvocation: (record) => {
      deps.state.note({ tool: record.tool, status: record.status, message: record.message });
      hooks.onInvocation(record);
    },
  });
}

export function createDesktopTools(deps: DesktopToolDeps): ToolDefinition[] {
  return [
    observeScreenTool(deps),
    clickControlTool(deps),
    selectRecordTool(deps),
    replaceFieldTool(deps),
    scrollScreenTool(deps),
    pressKeyTool(deps),
    waitForScreenTool(deps),
    setPlanTool(deps),
    verifyResultTool(deps),
    reportBlockerTool(deps),
  ];
}

function observeScreenTool(deps: DesktopToolDeps): ToolDefinition<z.ZodObject<{}>> {
  return {
    name: "observe_screen",
    version: "v1",
    description:
      "Capture a fresh screenshot and read the visible controls, fields, and rows. Use it first, and again after any action, because earlier observations go stale.",
    input: z.object({}),
    acts: false,
    run: () => observeNow(deps),
  };
}

function clickControlTool(deps: DesktopToolDeps) {
  return {
    name: "click_control",
    version: "v1",
    description:
      "Click the single visible control that best matches a short description, such as a button, link, tab, or icon name. Requires a fresh observation. Refuses when no control or several identical controls match.",
    input: z.object({ control: z.string().trim().min(1).max(200) }),
    acts: true,
    run: async (input: { control: string }): Promise<ToolResult> => {
      const refusal = guardActingTool(deps);
      if (refusal !== null) return refusal;
      const observation = deps.state.observation!;
      const grounded = await deps.grounding.selectControl({ observation, intent: input.control, signal: deps.signal });
      if (grounded.status === "abstained") return groundingRefusal("control", grounded.reason, grounded.detail);
      if (grounded.value.disabled === true) return disabledRefusal(grounded.value.label);
      const target = centerOf(grounded.value);
      return withSubject(sendBatch(deps, [{ kind: "click", ...target, observationId: observation.id }], `clicked "${grounded.value.label}"`), `clicked "${grounded.value.label}"`);
    },
  } satisfies ToolDefinition<z.ZodType<{ control: string }>>;
}

function selectRecordTool(deps: DesktopToolDeps) {
  return {
    name: "select_record",
    version: "v1",
    description:
      "Select the table row whose visible text contains this identity (a name or code, matched as whole words). Refuses when no row or more than one row matches, so an ambiguous record is never selected.",
    input: z.object({ identity: z.string().trim().min(1).max(200) }),
    acts: true,
    run: async (input: { identity: string }): Promise<ToolResult> => {
      const refusal = guardActingTool(deps);
      if (refusal !== null) return refusal;
      const observation = deps.state.observation!;
      const match = deps.grounding.matchUniqueRecord({ observation, identity: input.identity });
      if (match.status === "abstained") return groundingRefusal("record", match.reason, match.detail);
      const target = centerOf(match.value);
      return sendBatch(deps, [{ kind: "click", ...target, observationId: observation.id }], `selected the row for "${input.identity}"`);
    },
  } satisfies ToolDefinition<z.ZodType<{ identity: string }>>;
}

function replaceFieldTool(deps: DesktopToolDeps) {
  return {
    name: "replace_field",
    version: "v1",
    description:
      "Click the single visible field that best matches a description (its caption or placeholder), select its existing text, and type the replacement. Does not submit or save. Requires a fresh observation.",
    input: z.object({
      field: z.string().trim().min(1).max(200),
      text: z.string().max(1_000),
    }),
    acts: true,
    run: async (input: { field: string; text: string }): Promise<ToolResult> => {
      const refusal = guardActingTool(deps);
      if (refusal !== null) return refusal;
      const observation = deps.state.observation!;
      const grounded = await deps.grounding.selectField({ observation, intent: input.field, signal: deps.signal });
      if (grounded.status === "abstained") return groundingRefusal("field", grounded.reason, grounded.detail);
      if (grounded.value.disabled === true) return disabledRefusal(grounded.value.label);
      const target = centerOf(grounded.value);
      return withSubject(
        sendBatch(
          deps,
          [
            { kind: "click", ...target, observationId: observation.id },
            { kind: "select_all_and_type", text: input.text, observationId: observation.id },
          ],
          `replaced the text of "${grounded.value.label}"`,
        ),
        `filled in "${grounded.value.label}"`,
      );
    },
  } satisfies ToolDefinition<z.ZodType<{ field: string; text: string }>>;
}

function scrollScreenTool(deps: DesktopToolDeps) {
  return {
    name: "scroll_screen",
    version: "v1",
    description: "Scroll the visible area up or down by a bounded number of wheel steps. Invalidates the current observation; observe again afterwards.",
    input: z.object({
      direction: z.enum(["up", "down"]),
      steps: z.number().int().min(1).max(MAX_SCROLL_STEPS),
    }),
    acts: true,
    run: async (input: { direction: "up" | "down"; steps: number }): Promise<ToolResult> => {
      const refusal = guardActingTool(deps);
      if (refusal !== null) return refusal;
      const delta = input.direction === "down" ? input.steps : -input.steps;
      return sendBatch(deps, [{ kind: "scroll", delta, observationId: deps.state.observation!.id }], `scrolled ${input.direction} ${input.steps}`);
    },
  } satisfies ToolDefinition<z.ZodType<{ direction: "up" | "down"; steps: number }>>;
}

function pressKeyTool(deps: DesktopToolDeps) {
  return {
    name: "press_key",
    version: "v1",
    description: `Press one key or key chord. Allowed: ${SUPPORTED_KEYS.join(", ")}. Requires a fresh observation.`,
    input: z.object({ key: z.enum(SUPPORTED_KEYS) }),
    acts: true,
    run: async (input: { key: (typeof SUPPORTED_KEYS)[number] }): Promise<ToolResult> => {
      if (keysymsForChord(input.key) === null) return { status: "refused", message: `key "${input.key}" is not supported` };
      const refusal = guardActingTool(deps);
      if (refusal !== null) return refusal;
      return sendBatch(deps, [{ kind: "key", key: input.key, observationId: deps.state.observation!.id }], `pressed ${input.key}`);
    },
  } satisfies ToolDefinition<z.ZodType<{ key: (typeof SUPPORTED_KEYS)[number] }>>;
}

function waitForScreenTool(deps: DesktopToolDeps) {
  return {
    name: "wait_for_screen",
    version: "v1",
    description:
      "Wait for the screen to finish changing, then capture a fresh observation. The wait is shortened when the task deadline is close, and refused when there is no time left to read the screen.",
    input: z.object({ ms: z.number().int().min(WAIT_MIN_MS).max(WAIT_MAX_MS) }),
    acts: false,
    run: async (input: { ms: number }): Promise<ToolResult> => {
      const budget = remainingMs(deps) - OBSERVATION_RESERVE_MS;
      if (budget < WAIT_MIN_MS) return deadlineRefusal();
      const ms = Math.min(input.ms, budget);
      await deps.executor.run([{ kind: "wait", ms, observationId: deps.executor.latestScreenshot?.observationId ?? "" }]);
      const observed = await observeNow(deps);
      return observed.status === "ok" ? { ...observed, message: `waited ${ms} ms; ${observed.message}` } : observed;
    },
  } satisfies ToolDefinition<z.ZodType<{ ms: number }>>;
}

function setPlanTool(deps: DesktopToolDeps) {
  return {
    name: "set_plan",
    version: "v2",
    description:
      "Record the plan: the goal, optional steps, and completion conditions. Each condition must be a fact one screen can show (for a question, a process fact such as 'the filtered list is shown', not a computed total). Call it before acting, and again to revise conditions after verify_result reports them as partial or not supported.",
    input: z.object({
      goal: z.string().trim().min(1).max(300),
      steps: z.array(z.string().trim().min(1).max(200)).max(12).default([]),
      completion_conditions: z.array(z.string().trim().min(1).max(300)).min(1).max(6),
    }),
    acts: false,
    run: async (input: { goal: string; steps: string[]; completion_conditions: string[] }): Promise<ToolResult> => {
      deps.state.setPlan({ goal: input.goal, steps: input.steps, completionConditions: input.completion_conditions });
      return okResult(`plan recorded with ${input.completion_conditions.length} completion condition(s)`);
    },
  } satisfies ToolDefinition<z.ZodType<{ goal: string; steps: string[]; completion_conditions: string[] }>>;
}

function verifyResultTool(deps: DesktopToolDeps) {
  return {
    name: "verify_result",
    version: "v2",
    description:
      "Check each completion condition of the recorded plan against a fresh observation and return the evidence for each one (supported, partial, not_supported, or insufficient_evidence). Does not end the task. The task ends only after every condition is supported and nothing changed since; if a condition is not, act to make it visible, revise the plan, or report a blocker.",
    input: z.object({}),
    acts: false,
    run: () => verifyNow(deps),
  } satisfies ToolDefinition<z.ZodType<Record<string, never>>>;
}

function reportBlockerTool(deps: DesktopToolDeps) {
  return {
    name: "report_blocker",
    version: "v1",
    description:
      "Report that the task cannot be completed safely: the target is ambiguous or missing, the request is impossible, or the screen cannot be read. The task then ends as failed with this reason. Make no further changes after calling it.",
    input: z.object({ reason: z.string().trim().min(1).max(500) }),
    acts: false,
    run: async (input: { reason: string }): Promise<ToolResult> => {
      deps.state.blocker = input.reason;
      return okResult("blocker recorded; the task will end as failed");
    },
  } satisfies ToolDefinition<z.ZodType<{ reason: string }>>;
}
