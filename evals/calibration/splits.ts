import { hashCanonical } from "../freeze/freeze-store.ts";
import { compareText } from "./metrics.ts";
import { MIN_LABELLED_TRIALS } from "./schema.ts";
import type {
  CalibrationRunConfig,
  CalibrationSplit,
  FrozenVersions,
  LabelledTrial,
  ScoredDataset,
  ValidatedSplits,
} from "./types.ts";

function assertFrozenVersionsMatch(expected: FrozenVersions, actual: FrozenVersions): void {
  const fields: readonly (keyof FrozenVersions)[] = [
    "rubricVersion",
    "graderModel",
    "extractionVersion",
    "scoreMatrixVersion",
  ];
  const mismatches: string[] = [];
  for (const field of fields) {
    if (expected[field] !== actual[field]) {
      mismatches.push(`${field} (${expected[field]} != ${actual[field]})`);
    }
  }
  if (mismatches.length > 0) {
    throw new Error(`Frozen version drift detected: ${mismatches.join(", ")}`);
  }
}

function recordKeySplit(
  index: Map<string, CalibrationSplit>,
  label: string,
  key: string,
  split: CalibrationSplit,
): void {
  const existing = index.get(key);
  if (existing !== undefined && existing !== split) {
    throw new Error(`Split leak detected: ${label} ${JSON.stringify(key)} appears in ${existing} and ${split}`);
  }
  index.set(key, split);
}

function partitionAndCheckIntegrity(trials: readonly LabelledTrial[]): {
  rubricDev: LabelledTrial[];
  calibration: LabelledTrial[];
  heldOut: LabelledTrial[];
  doubleLabelled: LabelledTrial[];
} {
  const seenIds = new Set<string>();
  const sessionSplits = new Map<string, CalibrationSplit>();
  const screenSplits = new Map<string, CalibrationSplit>();
  const buckets = {
    rubricDev: [] as LabelledTrial[],
    calibration: [] as LabelledTrial[],
    heldOut: [] as LabelledTrial[],
    doubleLabelled: [] as LabelledTrial[],
  };

  for (const trial of trials) {
    if (seenIds.has(trial.id)) {
      throw new Error(`Duplicate trial id: ${JSON.stringify(trial.id)}`);
    }
    seenIds.add(trial.id);
    if (!trial.blind) {
      throw new Error(`Non-blind human label rejected for trial ${JSON.stringify(trial.id)}`);
    }
    recordKeySplit(sessionSplits, "sessionId", trial.sessionId, trial.split);
    recordKeySplit(screenSplits, "screenId", trial.screenId, trial.split);
    if (trial.secondaryLabel !== undefined) buckets.doubleLabelled.push(trial);
    if (trial.split === "rubric_dev") buckets.rubricDev.push(trial);
    else if (trial.split === "calibration") buckets.calibration.push(trial);
    else buckets.heldOut.push(trial);
  }
  return buckets;
}

function computeManifestHash(frozenVersions: FrozenVersions, trials: readonly LabelledTrial[]): string {
  const entries = [...trials]
    .sort((a, b) => compareText(a.id, b.id))
    .map((trial) => ({
      id: trial.id,
      sessionId: trial.sessionId,
      screenId: trial.screenId,
      split: trial.split,
    }));
  return hashCanonical({ frozenVersions, entries });
}

function computeDatasetHash(trials: readonly LabelledTrial[]): string {
  const entries = [...trials]
    .sort((a, b) => compareText(a.id, b.id))
    .map((trial) => ({
      id: trial.id,
      sessionId: trial.sessionId,
      screenId: trial.screenId,
      split: trial.split,
      label: trial.label,
      secondaryLabel: trial.secondaryLabel ?? null,
      probability: trial.probability,
      margin: trial.margin ?? null,
      blind: trial.blind,
      segment: trial.segment ?? null,
    }));
  return hashCanonical(entries);
}

export function validateSplits(config: CalibrationRunConfig, dataset: ScoredDataset): ValidatedSplits {
  assertFrozenVersionsMatch(config.frozenVersions, dataset.frozenVersions);
  if (dataset.configRunId !== config.runId) {
    throw new Error(`Dataset configRunId (${dataset.configRunId}) does not match config runId (${config.runId})`);
  }

  const minRequired = Math.max(MIN_LABELLED_TRIALS, config.dataset.minLabelledTrials);
  if (dataset.trials.length < minRequired) {
    throw new Error(`Dataset has ${dataset.trials.length} trials; minimum required is ${minRequired}`);
  }

  const buckets = partitionAndCheckIntegrity(dataset.trials);
  if (buckets.rubricDev.length === 0 || buckets.calibration.length === 0 || buckets.heldOut.length === 0) {
    throw new Error("All splits (rubric_dev, calibration, held_out) must be non-empty");
  }

  const doubleFraction = buckets.doubleLabelled.length / dataset.trials.length;
  if (doubleFraction < config.dataset.minDoubleLabelFraction) {
    throw new Error(
      `Double-labeled fraction ${doubleFraction.toFixed(4)} is below minimum ${config.dataset.minDoubleLabelFraction}`,
    );
  }

  const agreementDoubleLabelled = buckets.doubleLabelled.filter((trial) => trial.split !== "held_out");

  return {
    rubricDev: buckets.rubricDev,
    calibration: buckets.calibration,
    heldOut: buckets.heldOut,
    doubleLabelled: buckets.doubleLabelled,
    agreementDoubleLabelled,
    manifestHash: computeManifestHash(dataset.frozenVersions, dataset.trials),
    datasetHash: computeDatasetHash(dataset.trials),
  };
}
