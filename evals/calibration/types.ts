export type CalibrationGate = "grounding" | "verification" | "decision_judge";

export type CalibrationSplit = "rubric_dev" | "calibration" | "held_out";

export type TriageCategory = "ambiguous_rubric" | "missing_evidence" | "model_error";

export interface FrozenVersions {
  readonly rubricVersion: string;
  readonly graderModel: string;
  readonly extractionVersion: string;
  readonly scoreMatrixVersion: string;
}

export interface PreRegisteredBars {
  readonly minPrecision: number;
  readonly minRecall: number;
  readonly maxOverallAgreementDivergence: number;
  readonly maxFalsePositiveDivergence: number;
  readonly maxFalseNegativeDivergence: number;
  readonly falsePositiveCost: number;
  readonly falseNegativeCost: number;
  readonly mde: number;
  readonly readScoresAsConfidence: boolean;
}

export interface CalibrationDatasetConfig {
  readonly minLabelledTrials: number;
  readonly kFolds: number;
  readonly splitKey: "sessionId" | "screenId";
  readonly minDoubleLabelFraction: number;
}

export interface CalibrationRunConfig {
  readonly runId: string;
  readonly gate: CalibrationGate;
  readonly axisName: string;
  readonly frozenVersions: FrozenVersions;
  readonly dataset: CalibrationDatasetConfig;
  readonly preRegisteredBars: PreRegisteredBars;
}

export interface LabelledTrial {
  readonly id: string;
  readonly sessionId: string;
  readonly screenId: string;
  readonly split: CalibrationSplit;
  readonly label: boolean;
  readonly probability: number;
  readonly margin?: number;
  readonly blind: boolean;
  readonly secondaryLabel?: boolean;
  readonly segment?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ScoredDataset {
  readonly configRunId: string;
  readonly frozenVersions: FrozenVersions;
  readonly trials: readonly LabelledTrial[];
}

export interface ConfusionCounts {
  readonly tp: number;
  readonly fp: number;
  readonly tn: number;
  readonly fn: number;
  readonly precision: number | null;
  readonly recall: number | null;
  readonly errorCost: number;
}

export interface SegmentMetrics {
  readonly segmentKey: string;
  readonly segmentValue: string;
  readonly trialCount: number;
  readonly confusion: ConfusionCounts;
}

export interface ValidatedSplits {
  readonly rubricDev: readonly LabelledTrial[];
  readonly calibration: readonly LabelledTrial[];
  readonly heldOut: readonly LabelledTrial[];
  readonly doubleLabelled: readonly LabelledTrial[];
  readonly agreementDoubleLabelled: readonly LabelledTrial[];
  readonly manifestHash: string;
  readonly datasetHash: string;
}

export interface AgreementDisagreement {
  readonly trialId: string;
  readonly sessionId: string;
  readonly screenId: string;
  readonly label: boolean;
  readonly predicted: boolean;
  readonly probability: number;
  readonly direction: "false_positive" | "false_negative";
  readonly triageCategory: TriageCategory | null;
}

export interface AgreementReport {
  readonly threshold: number;
  readonly rubricDevCount: number;
  readonly doubleLabelledCount: number;
  readonly interExpertCeiling: number | null;
  readonly overallAgreement: number;
  readonly overallGap: number | null;
  readonly falsePositiveRate: number | null;
  readonly falseNegativeRate: number | null;
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly disagreements: readonly AgreementDisagreement[];
}

export interface FoldResult {
  readonly fold: number;
  readonly trainCount: number;
  readonly validationCount: number;
  readonly feasible: boolean;
  readonly selectedThreshold: number | null;
  readonly selectedMinMargin?: number | null;
  readonly trainMetrics: ConfusionCounts | null;
  readonly validationMetrics: ConfusionCounts | null;
}

export interface KFoldReport {
  readonly kFolds: number;
  readonly candidateThresholds: readonly number[];
  readonly candidateMarginThresholds?: readonly number[];
  readonly folds: readonly FoldResult[];
  readonly feasibleFoldCount: number;
  readonly infeasibleFoldCount: number;
  readonly selectedThreshold: number | null;
  readonly selectedMinMargin?: number | null;
}

export type HoldoutAdoption = "tuned" | "default_0.50";

export interface HoldoutReport {
  readonly defaultThreshold: 0.5;
  readonly candidateThreshold: number | null;
  readonly candidateMinMargin?: number | null;
  readonly defaultMetrics: ConfusionCounts;
  readonly tunedMetrics: ConfusionCounts | null;
  readonly improvement: number;
  readonly meetsMinimums: boolean;
  readonly adopted: HoldoutAdoption;
  readonly adoptedThreshold: number;
  readonly adoptedMinMargin?: number | null;
  readonly markerPath: string;
  readonly configHash: string;
}

export type ProbabilityCalibrationReport =
  | {
      readonly applied: false;
      readonly reason: string;
      readonly adopted: false;
    }
  | {
      readonly applied: true;
      readonly method: "platt";
      readonly intercept: number;
      readonly slope: number;
      readonly oofBrier: number;
      readonly oofEce: number;
      readonly rawHoldoutBrier: number;
      readonly rawHoldoutEce: number;
      readonly calibratedHoldoutBrier: number;
      readonly calibratedHoldoutEce: number;
      readonly brierImprovement: number;
      readonly adopted: boolean;
      readonly reason: string;
    };

export type CalibrationRunStatus = "passed" | "failed" | "halted_agreement";

export interface CalibrationDatasetCounts {
  readonly total: number;
  readonly rubricDev: number;
  readonly calibration: number;
  readonly heldOut: number;
  readonly doubleLabelled: number;
}

export interface CalibrationRunReport {
  readonly status: CalibrationRunStatus;
  readonly runId: string;
  readonly gate: CalibrationGate;
  readonly axisName: string;
  readonly frozenVersions: FrozenVersions;
  readonly preRegisteredBars: PreRegisteredBars;
  readonly manifestHash: string;
  readonly configHash: string;
  readonly counts: CalibrationDatasetCounts;
  readonly agreement: AgreementReport;
  readonly kfold: KFoldReport | null;
  readonly holdout: HoldoutReport | null;
  readonly probabilityCalibration: ProbabilityCalibrationReport | null;
  readonly segmentMetrics: readonly SegmentMetrics[];
}
