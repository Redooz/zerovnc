import type { LoadedFixture } from "../fixtures/schema.ts";
import type {
  AgentClient,
  DesktopControl,
  EvalTelemetrySink,
  TraceSource,
} from "../ports.ts";
import type { DesktopAccess } from "../fixtures/schema.ts";
import type { ReliabilityProfile } from "./reliability.ts";
import type { PreRegistrationHeader, TrialReport } from "./report-types.ts";

export type EvalMode = "reliability" | "smoke" | "learning";
export type TrialOrder = "sequential" | "interleaved";

export interface EvalOptions {
  readonly fixtures: readonly LoadedFixture[];
  readonly agent: AgentClient;
  readonly desktop: DesktopControl | null;
  readonly access: DesktopAccess;
  readonly secrets: readonly string[];
  readonly mode?: EvalMode;
  readonly profile?: Partial<ReliabilityProfile>;
  readonly trialOrder?: TrialOrder;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly configVersions?: Readonly<Record<string, string>>;
  readonly evalRunId?: string;
  readonly traceSource?: TraceSource;
  readonly telemetrySink?: EvalTelemetrySink;
  readonly pollIntervalMs?: number;
  readonly deadlineMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface RunPlan {
  readonly evalRunId: string;
  readonly mode: EvalMode;
  readonly trialOrder: TrialOrder;
  readonly profile: ReliabilityProfile;
  readonly emitsPassK: boolean;
  readonly preRegistration: PreRegistrationHeader;
  readonly warnings: readonly string[];
}

export interface Timing {
  readonly pollIntervalMs: number;
  readonly deadlineMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export interface ScheduledTrial {
  readonly loaded: LoadedFixture;
  readonly trialIndex: number;
}

export interface ExecutedTrial {
  readonly report: TrialReport;
  readonly rawTaskId: string | null;
}
