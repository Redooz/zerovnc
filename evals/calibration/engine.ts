import { hashCanonical } from "../freeze/freeze-store.ts";
import { evaluateAgreement } from "./agreement.ts";
import { assertHoldoutConfigValid, evaluateHoldoutOnce } from "./holdout.ts";
import { DEFAULT_CANDIDATE_THRESHOLDS, runStratifiedKFold } from "./kfold.ts";
import { computeSegmentMetrics, DEFAULT_THRESHOLD } from "./metrics.ts";
import { runProbabilityCalibration } from "./probability-calibration.ts";
import { parseCalibrationConfig, parseLabelledDataset } from "./schema.ts";
import { validateSplits } from "./splits.ts";
import type { CalibrationRunConfig, CalibrationRunReport, ValidatedSplits } from "./types.ts";

export interface RunCalibrationInput {
  readonly config: unknown;
  readonly dataset: unknown;
  readonly markerPath: string;
  readonly candidateThresholds?: readonly number[];
  readonly candidateMarginThresholds?: readonly number[];
  readonly agreementThreshold?: number;
  readonly frozenConfigPath?: string;
  readonly expectedConfigHash?: string;
  readonly recordedAt?: string;
}

function resolveMargins(
  config: CalibrationRunConfig,
  inputMargins: readonly number[] | undefined,
  trials: readonly { readonly margin?: number }[],
): readonly number[] | undefined {
  if (inputMargins !== undefined) return inputMargins;
  if (config.gate === "grounding" && trials.some((trial) => trial.margin !== undefined)) {
    return [0];
  }
  return undefined;
}

function buildConfigHash(
  config: CalibrationRunConfig,
  splits: ValidatedSplits,
  candidateThresholds: readonly number[],
  candidateMarginThresholds: readonly number[] | undefined,
  agreementThreshold: number,
): string {
  return hashCanonical({
    config,
    manifestHash: splits.manifestHash,
    datasetHash: splits.datasetHash,
    candidateThresholds,
    candidateMarginThresholds: candidateMarginThresholds ?? null,
    agreementThreshold,
  });
}

function buildBaseReport(
  config: CalibrationRunConfig,
  manifestHash: string,
  configHash: string,
  counts: CalibrationRunReport["counts"],
  agreement: CalibrationRunReport["agreement"],
) {
  return {
    runId: config.runId,
    gate: config.gate,
    axisName: config.axisName,
    frozenVersions: config.frozenVersions,
    preRegisteredBars: config.preRegisteredBars,
    manifestHash,
    configHash,
    counts,
    agreement,
  };
}

function prepareCalibration(input: RunCalibrationInput) {
  const config = parseCalibrationConfig(input.config);
  const dataset = parseLabelledDataset(input.dataset);
  const splits = validateSplits(config, dataset);
  const candidateThresholds = input.candidateThresholds ?? DEFAULT_CANDIDATE_THRESHOLDS;
  const candidateMarginThresholds = resolveMargins(config, input.candidateMarginThresholds, dataset.trials);
  const agreementThreshold = input.agreementThreshold ?? DEFAULT_THRESHOLD;
  const configHash = buildConfigHash(
    config,
    splits,
    candidateThresholds,
    candidateMarginThresholds,
    agreementThreshold,
  );
  const guardContext = {
    configHash,
    frozenConfigPath: input.frozenConfigPath,
    expectedConfigHash: input.expectedConfigHash,
    datasetHash: splits.datasetHash,
    splitManifestHash: splits.manifestHash,
  };
  assertHoldoutConfigValid(config, guardContext);
  const counts = {
    total: dataset.trials.length,
    rubricDev: splits.rubricDev.length,
    calibration: splits.calibration.length,
    heldOut: splits.heldOut.length,
    doubleLabelled: splits.doubleLabelled.length,
  };
  return { config, splits, candidateThresholds, candidateMarginThresholds, agreementThreshold, guardContext, counts };
}

export function runCalibration(input: RunCalibrationInput): CalibrationRunReport {
  const prep = prepareCalibration(input);
  const { config, splits, guardContext } = prep;
  const agreement = evaluateAgreement(
    config,
    splits.rubricDev,
    splits.agreementDoubleLabelled,
    prep.agreementThreshold,
  );
  const base = buildBaseReport(config, splits.manifestHash, guardContext.configHash, prep.counts, agreement);

  if (!agreement.passed) {
    return {
      ...base,
      status: "halted_agreement",
      kfold: null,
      holdout: null,
      probabilityCalibration: null,
      segmentMetrics: [],
    };
  }

  const kfold = runStratifiedKFold(config, splits.calibration, prep.candidateThresholds, prep.candidateMarginThresholds);
  const holdout = evaluateHoldoutOnce(config, splits.heldOut, kfold.selectedThreshold, {
    ...guardContext,
    markerPath: input.markerPath,
    candidateMinMargin: kfold.selectedMinMargin,
    recordedAt: input.recordedAt,
  });
  const probabilityCalibration = runProbabilityCalibration(config, splits.calibration, splits.heldOut);
  const segmentMetrics = computeSegmentMetrics(
    splits.heldOut,
    holdout.adoptedThreshold,
    config.preRegisteredBars,
    holdout.adoptedMinMargin ?? undefined,
  );

  return {
    ...base,
    status: holdout.meetsMinimums ? "passed" : "failed",
    kfold,
    holdout,
    probabilityCalibration,
    segmentMetrics,
  };
}
