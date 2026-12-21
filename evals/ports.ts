import type { AgentSubmission } from "./fixtures.ts";
import type { AgentOutcome } from "./graders/index.ts";
import type { AppStateEvidence } from "./graders/app-state.ts";

export interface RequestBudget {
  readonly timeoutMs: number;
}

export interface AgentClient {
  submit(submission: AgentSubmission, budget?: RequestBudget): Promise<string>;
  poll(taskId: string, budget?: RequestBudget): Promise<AgentOutcome>;
}

export interface DesktopControl {
  reset(): Promise<void>;
  check(practice: unknown): Promise<AppStateEvidence>;
}
