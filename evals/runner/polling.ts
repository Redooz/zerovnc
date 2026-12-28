import type { AgentOutcome } from "../graders/index.ts";
import type { AgentClient } from "../ports.ts";
import { classifyPollError, type ClassifiedPollError } from "./poll-errors.ts";
import type { Timing } from "./types.ts";

export interface PollResult {
  readonly outcome: AgentOutcome | null;
  readonly timedOut: boolean;
  readonly elapsedMs: number;
  readonly pollErrors: readonly ClassifiedPollError[];
  readonly permanentPollError?: ClassifiedPollError;
}

export async function pollUntilTerminal(
  agent: AgentClient,
  taskId: string,
  started: number,
  timing: Timing,
  secrets: readonly string[],
): Promise<PollResult> {
  const pollErrors: ClassifiedPollError[] = [];
  for (;;) {
    const elapsedBeforePoll = timing.now() - started;
    const remainingBeforePoll = timing.deadlineMs - elapsedBeforePoll;
    if (remainingBeforePoll <= 0) {
      return { outcome: null, timedOut: true, elapsedMs: elapsedBeforePoll, pollErrors };
    }
    let current: AgentOutcome | null = null;
    try {
      current = await agent.poll(taskId, { timeoutMs: remainingBeforePoll });
    } catch (error) {
      const classified = classifyPollError(error, secrets);
      pollErrors.push(classified);
      if (classified.disposition === "permanent") {
        return {
          outcome: { status: "poll_error", summary: classified.message },
          timedOut: false,
          elapsedMs: timing.now() - started,
          pollErrors,
          permanentPollError: classified,
        };
      }
    }
    if (current !== null && current.status !== "in_progress") {
      const elapsedMs = timing.now() - started;
      return {
        outcome: current,
        timedOut: elapsedMs > timing.deadlineMs,
        elapsedMs,
        pollErrors,
      };
    }
    const elapsedAfterPoll = timing.now() - started;
    if (elapsedAfterPoll >= timing.deadlineMs) {
      return { outcome: null, timedOut: true, elapsedMs: elapsedAfterPoll, pollErrors };
    }
    const remaining = timing.deadlineMs - elapsedAfterPoll;
    await timing.sleep(Math.min(timing.pollIntervalMs, Math.max(0, remaining)));
  }
}
