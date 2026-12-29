import { hashCanonical } from "../freeze/freeze-store.ts";
import { evaluateAgreement } from "./agreement.ts";
import { evaluateHoldoutOnce } from "./holdout.ts";
import { runStratifiedKFold } from "./kfold.ts";
import { computeSegmentMetrics } from "./metrics.ts";
import { runProbabilityCalibration } from "./probability-calibration.ts";
import { parseCalibrationConfig, parseLabelledDataset } from "./schema.ts";
import { validateSplits } from "./splits.ts";
import type { CalibrationRunConfig, CalibrationRunReport } from "./types.ts";

export interface RunCalibrationInput {
  readonly config: unknown;
  readonly dataset: unknown;
  readonly candidateThresholds?: readonly number[];
  readonly agreementThreshold?: number;
  readonly markerPath?: string;
  readonly frozenConfigPath?: string;
  readonly expectedConfigHash?: string;
  readonly recordedAt?: string;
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

export function runCalibration(input: RunCalibrationInput): CalibrationRunReport {
  const config = parseCalibrationConfig(input.config);
  const dataset = parseLabelledDataset(input.dataset);
  const splits = validateSplits(config, dataset);
  const configHash = hashCanonical({ config, manifestHash: splits.manifestHash });
  const counts = {
    total: dataset.trials.length,
    rubricDev: splits.rubricDev.length,
    calibration: splits.calibration.length,
    heldOut: splits.heldOut.length,
    doubleLabelled: splits.doubleLabelled.length,
  };
  const agreement = evaluateAgreement(config, splits.rubricDev, splits.doubleLabelled, input.agreementThreshold);
  const base = buildBaseReport(config, splits.manifestHash, configHash, counts, agreement);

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

  const kfold = runStratifiedKFold(config, splits.calibration, input.candidateThresholds);
  const holdout = evaluateHoldoutOnce(config, splits.heldOut, kfold.selectedThreshold, {
    configHash,
    markerPath: input.markerPath,
    frozenConfigPath: input.frozenConfigPath,
    expectedConfigHash: input.expectedConfigHash,
    recordedAt: input.recordedAt,
  });
  const probabilityCalibration = runProbabilityCalibration(config, splits.calibration, splits.heldOut);
  const segmentMetrics = computeSegmentMetrics(splits.heldOut, holdout.adoptedThreshold, config.preRegisteredBars);

  return {
    ...base,
    status: holdout.meetsMinimums ? "passed" : "failed",
    kfold,
    holdout,
    probabilityCalibration,
    segmentMetrics,
  };
}
