import { z } from "zod";
import { GULF_TAGS, type SingleLeverSpec, type TaxonomyReport } from "../diagnosis/types.ts";
import type { SerializedEvalReport } from "../runner/report.ts";

const NonEmpty = z.string().trim().min(1);
const VerdictSchema = z.enum(["pass", "fail", "not_evaluated"]);
const EvalModeSchema = z.enum(["reliability", "smoke", "learning"]);
const TrialOrderSchema = z.enum(["sequential", "interleaved"]);
const SegmentSchema = z.object({
  app: NonEmpty,
  locale: z.enum(["es_ES", "en_US"]),
  level: z.enum(["easy", "medium", "hard"]),
  split: z.enum(["development", "held_out"]),
  task_type: z.enum(["mutation", "query", "refusal"]),
});

const NumericDistributionSchema = z.object({
  min: z.number().finite(),
  median: z.number().finite(),
  max: z.number().finite(),
});

const TaskReliabilitySummarySchema = z.object({
  fixtureId: NonEmpty,
  segment: SegmentSchema,
  nTotal: z.number().int().min(0),
  nEvaluated: z.number().int().min(0),
  nPasses: z.number().int().min(0),
  nFails: z.number().int().min(0),
  nNotEvaluated: z.number().int().min(0),
  pass1: z.number().finite().nullable(),
  passK: z.number().finite().nullable(),
  insufficientValidTrials: z.boolean(),
  qualityTag: z.enum(["hard_or_broken", "high_variance", "reliable", "below_target", "insufficient_trials"]),
});

const SegmentReliabilitySummarySchema = z.object({
  segmentKey: z.enum(["app", "locale", "level", "split", "task_type"]),
  value: z.string(),
  taskCount: z.number().int().min(0),
  evaluatedTaskCount: z.number().int().min(0),
  meetingTargetCount: z.number().int().min(0),
  fractionMeetingTarget: z.number().finite().nullable(),
  pass1Distribution: NumericDistributionSchema.nullable(),
  passKDistribution: NumericDistributionSchema.nullable(),
  failingTasks: z.array(z.string()),
  flakyTasks: z.array(z.string()),
});

const CheckResultSchema = z.object({
  name: NonEmpty,
  outcome: VerdictSchema,
  detail: z.string(),
  falseSuccess: z.boolean().optional(),
});

const ClassifiedPollErrorSchema = z.object({
  disposition: z.enum(["transient", "permanent"]),
  kind: z.enum([
    "network",
    "timeout",
    "rate_limited",
    "server_error",
    "client_error",
    "invalid_json",
    "schema_mismatch",
    "unknown",
  ]),
  status: z.number().int().optional(),
  message: z.string(),
});

const TrialReportSchema = z.object({
  fixtureId: NonEmpty,
  trialIndex: z.number().int().min(0),
  segment: SegmentSchema,
  file: z.string(),
  taskId: z.string().nullable(),
  expectedStatus: z.string(),
  actualStatus: z.string(),
  elapsedMs: z.number().finite().min(0),
  timedOut: z.boolean(),
  verdict: VerdictSchema,
  checks: z.array(CheckResultSchema),
  summary: z.string(),
  pollErrors: z.array(ClassifiedPollErrorSchema),
  resetError: z.string().optional(),
});

export const SingleLeverSpecSchema: z.ZodType<SingleLeverSpec> = z
  .object({
    leverType: z.enum(["prompt", "architecture", "model", "fine_tune"]),
    leverDescription: NonEmpty,
    changedVersions: z.record(NonEmpty, z.object({ before: NonEmpty, after: NonEmpty }).strict()),
  })
  .strict();

function checkUniqueKeys<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  pathFor: (index: number) => (string | number)[],
  label: string,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item === undefined) continue;
    const key = keyOf(item);
    if (seen.has(key)) {
      ctx.addIssue({ code: "custom", path: pathFor(i), message: `Duplicate ${label} "${key}"` });
    }
    seen.add(key);
  }
}

function refineTaxonomyReport(
  data: TaxonomyReport,
  ctx: z.RefinementCtx,
): void {
  checkUniqueKeys(
    data.failureModes,
    (mode) => mode.id,
    (i) => ["failureModes", i, "id"],
    "failure mode id",
    ctx,
  );
}

function refineSerializedEvalReport(
  data: SerializedEvalReport,
  ctx: z.RefinementCtx,
): void {
  if (data.mode !== data.preRegistration.mode) {
    ctx.addIssue({
      code: "custom",
      path: ["preRegistration", "mode"],
      message: `Report mode "${data.mode}" does not match preRegistration.mode "${data.preRegistration.mode}"`,
    });
  }
  if (data.preRegistration.emitsPassK !== (data.mode === "reliability")) {
    ctx.addIssue({
      code: "custom",
      path: ["preRegistration", "emitsPassK"],
      message: `Mode "${data.mode}" requires emitsPassK=${String(data.mode === "reliability")}`,
    });
  }
  if (data.mode === "smoke" && (data.preRegistration.n !== 1 || data.preRegistration.k !== 1)) {
    ctx.addIssue({
      code: "custom",
      path: ["preRegistration", "n"],
      message: `Smoke mode requires k=1 and n=1 (got k=${data.preRegistration.k}, n=${data.preRegistration.n})`,
    });
  }
  if (data.mode === "reliability" && data.preRegistration.n < data.preRegistration.k) {
    ctx.addIssue({
      code: "custom",
      path: ["preRegistration", "n"],
      message: `Reliability mode requires n (${data.preRegistration.n}) >= k (${data.preRegistration.k})`,
    });
  }
  checkUniqueKeys(data.axes, (a) => a.axis, (i) => ["axes", i, "axis"], "axis", ctx);
  checkUniqueKeys(data.tasks, (t) => t.fixtureId, (i) => ["tasks", i, "fixtureId"], "task", ctx);
  checkUniqueKeys(
    data.segments,
    (s) => `${s.segmentKey}:${s.value}`,
    (i) => ["segments", i],
    "segment",
    ctx,
  );
}

export const TaxonomyReportSchema: z.ZodType<TaxonomyReport> = z.object({
  source: NonEmpty,
  pulledAt: NonEmpty,
  uniqueTraceCount: z.number().int().min(0),
  totalLabelCount: z.number().int().min(0),
  openCodes: z.array(z.object({ code: NonEmpty, count: z.number().int().min(0), traceIds: z.array(z.string()) })),
  failureModes: z.array(
    z.object({
      id: NonEmpty,
      name: NonEmpty,
      gulf: z.enum(GULF_TAGS),
      count: z.number().int().min(0),
      rate: z.number().finite().min(0),
      segmentCounts: z.record(z.string(), z.record(z.string(), z.number().int().min(0))),
      exemplars: z.array(z.object({ traceId: NonEmpty, taskId: z.string().optional(), traceUrl: z.string().optional() })),
      linkedEvaluator: z.literal("none"),
    }),
  ),
  conflicts: z.array(
    z.object({ traceId: NonEmpty, annotatorIds: z.array(z.string()), failureModes: z.array(z.string()) }),
  ),
  saturation: z.object({
    uniqueTraceCount: z.number().int().min(0),
    codedTraceCount: z.number().int().min(0),
    milestones: z.array(z.object({ target: z.number().int().min(1), reached: z.boolean(), remaining: z.number().int().min(0) })),
    curve: z.array(
      z.object({
        traceIndex: z.number().int().min(0),
        traceId: NonEmpty,
        newModes: z.array(z.string()),
        cumulativeModes: z.number().int().min(0),
        consecutiveZeroNew: z.number().int().min(0),
      }),
    ),
    consecutiveZeroNewAtEnd: z.number().int().min(0),
    saturated: z.boolean(),
  }),
}).superRefine(refineTaxonomyReport);

export const SerializedEvalReportSchema: z.ZodType<SerializedEvalReport> = z.object({
  evalRunId: NonEmpty,
  generatedAt: NonEmpty,
  mode: EvalModeSchema,
  preRegistration: z.object({
    mode: EvalModeSchema,
    modeLabel: z.string(),
    emitsPassK: z.boolean(),
    k: z.number().int().min(1),
    n: z.number().int().min(1),
    targetPassK: z.number().finite().gt(0).lte(1),
    nJustification: z.string().optional(),
    trialOrder: TrialOrderSchema,
    startedAt: NonEmpty,
    configVersions: z.record(z.string(), z.string()).optional(),
  }),
  warnings: z.array(z.string()),
  counts: z.object({
    pass: z.number().int().min(0),
    fail: z.number().int().min(0),
    not_evaluated: z.number().int().min(0),
  }),
  axes: z.array(
    z.object({
      axis: NonEmpty,
      pass: z.number().int().min(0),
      fail: z.number().int().min(0),
      not_evaluated: z.number().int().min(0),
      passRate: z.number().finite().nullable(),
    }),
  ),
  tasks: z.array(TaskReliabilitySummarySchema),
  segments: z.array(SegmentReliabilitySummarySchema),
  trials: z.array(TrialReportSchema),
}).superRefine(refineSerializedEvalReport);
