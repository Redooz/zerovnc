import type { Observation } from "../../domain/perception/observation.ts";
import type { ToolStatus } from "./contract.ts";
import { screenKeyOf } from "../knowledge/knowledge.ts";

export interface PlanRecord {
  readonly goal: string;
  readonly steps: readonly string[];
  readonly completionConditions: readonly string[];
  readonly version: number;
}

export type ConditionLevel = "supported" | "partial" | "not_supported" | "insufficient_evidence";

export interface ConditionResult {
  readonly condition: string;
  readonly level: ConditionLevel;
}

export interface VerificationRecord {
  readonly observationId: string;
  readonly inputVersion: number;
  readonly planVersion: number;
  readonly results: readonly ConditionResult[];
}

export interface ProgressEntry {
  readonly tool: string;
  readonly status: ToolStatus;
  readonly message: string;
}

const MAX_PROGRESS_ENTRIES = 30;

export class TaskRunState {
  observation: Observation | null = null;
  inputVersion = 0;
  plan: PlanRecord | null = null;
  planVersion = 0;
  verification: VerificationRecord | null = null;
  blocker: string | null = null;
  startScreenKey: string | null = null;
  readonly actedSubjects: string[] = [];
  private readonly log: ProgressEntry[] = [];

  recordInput(): void {
    this.inputVersion += 1;
    this.observation = null;
  }

  setObservation(observation: Observation): void {
    this.observation = observation;
    if (this.startScreenKey === null) this.startScreenKey = screenKeyOf(observation);
  }

  noteActed(subject: string): void {
    if (subject.trim() === "" || this.actedSubjects.at(-1) === subject) return;
    this.actedSubjects.push(subject);
  }

  setPlan(plan: Omit<PlanRecord, "version">): void {
    this.planVersion += 1;
    this.plan = { ...plan, version: this.planVersion };
  }

  verificationCurrent(): boolean {
    const v = this.verification;
    return v !== null && this.plan !== null && v.inputVersion === this.inputVersion && v.planVersion === this.planVersion;
  }

  unsupportedConditions(): readonly ConditionResult[] {
    return this.verification?.results.filter((r) => r.level !== "supported") ?? [];
  }

  verificationPassed(): boolean {
    const v = this.verification;
    if (v === null || this.plan === null) return false;
    if (v.inputVersion !== this.inputVersion || v.planVersion !== this.planVersion) return false;
    return v.results.length > 0 && v.results.every((r) => r.level === "supported");
  }

  note(entry: ProgressEntry): void {
    this.log.push(entry);
    if (this.log.length > MAX_PROGRESS_ENTRIES) this.log.splice(0, this.log.length - MAX_PROGRESS_ENTRIES);
  }

  get progress(): readonly ProgressEntry[] {
    return this.log;
  }
}
