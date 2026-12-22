import { renderNotes } from "../knowledge/knowledge.ts";
import type { KnowledgeNote } from "../ports/knowledge-repository.ts";
import type { TaskRunState } from "../tools/run-state.ts";

export function renderState(state: TaskRunState, remainingMs: number, notes?: readonly KnowledgeNote[]): string {
  const lines: string[] = [];
  lines.push(`Time left: ${Math.max(0, Math.floor(remainingMs / 1000))} s.`);
  const learned = notes === undefined ? null : renderNotes(notes, state.startScreenKey);
  if (learned !== null) lines.push(learned.text);
  if (state.plan === null) {
    lines.push("Plan: none yet. Call set_plan first.");
  } else {
    lines.push(`Plan goal: ${state.plan.goal}`);
    lines.push("Completion conditions:");
    for (const condition of state.plan.completionConditions) lines.push(`- ${condition}`);
  }

  if (state.observation === null) {
    lines.push("Observation: none or stale. Call observe_screen before any action.");
  } else {
    const shown = state.observation.elements.filter((element) => element.visible).slice(0, 80);
    lines.push(`Observation ${state.observation.id} (fresh). Visible elements (${shown.length} shown):`);
    for (const element of shown) {
      lines.push(`- ${element.kind} "${clip(element.label, 120)}"${valueText(element)}${element.disabled === true ? " (disabled)" : ""}`);
    }
  }

  lines.push(`Verification: ${verificationText(state)}`);
  const next = nextStepAfterVerification(state);
  if (next !== null) lines.push(`Next: ${next}`);
  lines.push(`Blocker: ${state.blocker ?? "none"}`);
  const recent = state.progress.slice(-10);
  if (recent.length > 0) {
    lines.push("Recent tool results:");
    for (const entry of recent) lines.push(`- ${entry.tool}: ${entry.status}: ${clip(entry.message, 200)}`);
  }
  lines.push("Choose the next tool calls.");
  return lines.join("\n");
}

export function nextStepAfterVerification(state: TaskRunState): string | null {
  const v = state.verification;
  if (v === null || state.verificationPassed()) return null;
  if (v.inputVersion !== state.inputVersion || v.planVersion !== state.planVersion) {
    return "call verify_result again before finishing.";
  }
  return "act to make the unsupported fact visible on screen, or revise the plan with set_plan using conditions one screen can show, or call report_blocker if the task cannot be verified. Do not finish yet.";
}

function verificationText(state: TaskRunState): string {
  const v = state.verification;
  if (v === null) return "not run yet. Call verify_result when the completion conditions look met.";
  if (state.verificationPassed()) return "passed and current.";
  if (v.inputVersion !== state.inputVersion || v.planVersion !== state.planVersion) {
    return "stale: the screen or plan changed after it. Call verify_result again.";
  }
  const open = v.results.filter((r) => r.level !== "supported").map((r) => `${r.condition} (${r.level})`);
  return `not passed. Not supported: ${open.join("; ")}.`;
}

function valueText(element: { value: { state: string; text?: string } }): string {
  if (element.value.state === "text") return ` = "${clip(element.value.text ?? "", 120)}"`;
  return element.value.state === "empty" ? " (empty)" : "";
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
}
