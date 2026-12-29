export { evaluateAgreement } from "./agreement.ts";
export { runCalibration, type RunCalibrationInput } from "./engine.ts";
export {
  scoreDecisionJudge,
  type DecisionJudgeInput,
  type DecisionJudgeResult,
} from "./gates/decision-judge.ts";
export {
  scoreGroundingGate,
  type GroundingGateInput,
  type GroundingGateResult,
} from "./gates/grounding-gate.ts";
export {
  auditPerceptionDisabledState,
  type DisabledFalseFlag,
  type PerceptionDisabledAuditReport,
  type PerceptionDisabledLabel,
  type PerceptionDisabledScreen,
  type PerceptionDisabledScreenAudit,
} from "./gates/perception-state.ts";
export {
  callWithSpendGuard,
  type GuardedCallResult,
  type SpendGuard,
} from "./gates/spend-guard.ts";
export {
  scoreVerificationGate,
  type VerificationGateInput,
  type VerificationGateResult,
} from "./gates/verification-gate.ts";
export { assertHoldoutConfigValid, evaluateHoldoutOnce, type HoldoutEvaluationOptions, type HoldoutGuardContext } from "./holdout.ts";
export { buildStratifiedFolds, DEFAULT_CANDIDATE_THRESHOLDS, runStratifiedKFold } from "./kfold.ts";
export {
  assertValidThreshold,
  compareText,
  computeConfusion,
  computeSegmentMetrics,
  DEFAULT_THRESHOLD,
  meetsPrecisionRecall,
} from "./metrics.ts";
export { computeBrierScore, computeEce, runProbabilityCalibration } from "./probability-calibration.ts";
export { MIN_K_FOLDS, MIN_LABELLED_TRIALS, parseCalibrationConfig, parseLabelledDataset } from "./schema.ts";
export { validateSplits } from "./splits.ts";
export type {
  AgreementDisagreement,
  AgreementReport,
  CalibrationDatasetConfig,
  CalibrationDatasetCounts,
  CalibrationGate,
  CalibrationRunConfig,
  CalibrationRunReport,
  CalibrationRunStatus,
  CalibrationSplit,
  ConfusionCounts,
  FoldResult,
  FrozenVersions,
  HoldoutAdoption,
  HoldoutReport,
  KFoldReport,
  LabelledTrial,
  PreRegisteredBars,
  ProbabilityCalibrationReport,
  ScoredDataset,
  SegmentMetrics,
  TriageCategory,
  ValidatedSplits,
} from "./types.ts";
