import { z } from "zod";
import type { CalibrationRunConfig, ScoredDataset } from "./types.ts";

export const MIN_LABELLED_TRIALS = 80;
export const MIN_K_FOLDS = 3;

const NonEmptyTrimmedString = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0 && value.trim() === value, "must be non-empty without outer whitespace");

const UnitOpenClosedSchema = z.number().finite().gt(0).max(1);
const UnitClosedSchema = z.number().finite().min(0).max(1);
const PositiveFiniteSchema = z.number().finite().gt(0);

const CalibrationGateSchema = z.enum(["grounding", "verification", "decision_judge"]);
const CalibrationSplitSchema = z.enum(["rubric_dev", "calibration", "held_out"]);

const FrozenVersionsSchema = z
  .object({
    rubricVersion: NonEmptyTrimmedString,
    graderModel: NonEmptyTrimmedString,
    extractionVersion: NonEmptyTrimmedString,
    scoreMatrixVersion: NonEmptyTrimmedString,
  })
  .strict();

const PreRegisteredBarsSchema = z
  .object({
    minPrecision: UnitOpenClosedSchema,
    minRecall: UnitOpenClosedSchema,
    maxOverallAgreementDivergence: UnitClosedSchema,
    maxFalsePositiveDivergence: UnitClosedSchema,
    maxFalseNegativeDivergence: UnitClosedSchema,
    falsePositiveCost: PositiveFiniteSchema,
    falseNegativeCost: PositiveFiniteSchema,
    mde: UnitOpenClosedSchema,
    readScoresAsConfidence: z.boolean(),
  })
  .strict();

const CalibrationDatasetConfigSchema = z
  .object({
    minLabelledTrials: z.number().int().min(MIN_LABELLED_TRIALS),
    kFolds: z.number().int().min(MIN_K_FOLDS),
    splitKey: z.enum(["sessionId", "screenId"]),
    minDoubleLabelFraction: UnitOpenClosedSchema,
  })
  .strict();

const CalibrationRunConfigSchema = z
  .object({
    runId: NonEmptyTrimmedString,
    gate: CalibrationGateSchema,
    axisName: NonEmptyTrimmedString,
    frozenVersions: FrozenVersionsSchema,
    dataset: CalibrationDatasetConfigSchema,
    preRegisteredBars: PreRegisteredBarsSchema,
  })
  .strict();

const LabelledTrialSchema = z
  .object({
    id: NonEmptyTrimmedString,
    sessionId: NonEmptyTrimmedString,
    screenId: NonEmptyTrimmedString,
    split: CalibrationSplitSchema,
    label: z.boolean(),
    probability: UnitClosedSchema,
    margin: UnitClosedSchema.optional(),
    blind: z.boolean(),
    secondaryLabel: z.boolean().optional(),
    segment: z.record(z.string(), z.string()).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const ScoredDatasetSchema = z
  .object({
    configRunId: NonEmptyTrimmedString,
    frozenVersions: FrozenVersionsSchema,
    trials: z.array(LabelledTrialSchema),
  })
  .strict();

export function parseCalibrationConfig(raw: unknown): CalibrationRunConfig {
  return CalibrationRunConfigSchema.parse(raw);
}

export function parseLabelledDataset(raw: unknown): ScoredDataset {
  return ScoredDatasetSchema.parse(raw);
}
