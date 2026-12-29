import { buildStratifiedFolds } from "./kfold.ts";
import type { CalibrationRunConfig, LabelledTrial, ProbabilityCalibrationReport } from "./types.ts";

const PROBABILITY_EPSILON = 1e-6;
const PLATT_LEARNING_RATE = 0.1;
const PLATT_STEPS = 400;
const PLATT_L2 = 1e-4;
const ECE_BIN_COUNT = 10;

interface PlattParams {
  readonly slope: number;
  readonly intercept: number;
}

function clampProbability(value: number): number {
  if (value < PROBABILITY_EPSILON) return PROBABILITY_EPSILON;
  if (value > 1 - PROBABILITY_EPSILON) return 1 - PROBABILITY_EPSILON;
  return value;
}

function logit(probability: number): number {
  const clamped = clampProbability(probability);
  return Math.log(clamped / (1 - clamped));
}

function sigmoid(value: number): number {
  if (value >= 0) return 1 / (1 + Math.exp(-value));
  const expValue = Math.exp(value);
  return expValue / (1 + expValue);
}

function fitPlatt(trials: readonly LabelledTrial[]): PlattParams {
  let slope = 1;
  let intercept = 0;
  const count = trials.length;
  if (count === 0) return { slope, intercept };

  const xs = trials.map((trial) => logit(trial.probability));
  const ys = trials.map((trial) => (trial.label ? 1 : 0));

  for (let step = 0; step < PLATT_STEPS; step++) {
    let gradSlope = 0;
    let gradIntercept = 0;
    for (let i = 0; i < count; i++) {
      const error = sigmoid(slope * xs[i]! + intercept) - ys[i]!;
      gradSlope += error * xs[i]!;
      gradIntercept += error;
    }
    slope -= PLATT_LEARNING_RATE * (gradSlope / count + PLATT_L2 * (slope - 1));
    intercept -= PLATT_LEARNING_RATE * (gradIntercept / count + PLATT_L2 * intercept);
  }
  return { slope, intercept };
}

function predictPlatt(probability: number, params: PlattParams): number {
  return sigmoid(params.slope * logit(probability) + params.intercept);
}

export function computeBrierScore(trials: readonly LabelledTrial[], probabilities: readonly number[]): number {
  if (trials.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < trials.length; i++) {
    const target = trials[i]!.label ? 1 : 0;
    const diff = probabilities[i]! - target;
    total += diff * diff;
  }
  return total / trials.length;
}

export function computeEce(
  trials: readonly LabelledTrial[],
  probabilities: readonly number[],
  binCount: number = ECE_BIN_COUNT,
): number {
  if (trials.length === 0) return 0;
  const counts = new Array<number>(binCount).fill(0);
  const probSums = new Array<number>(binCount).fill(0);
  const labelSums = new Array<number>(binCount).fill(0);

  for (let i = 0; i < trials.length; i++) {
    const prob = probabilities[i]!;
    const rawBin = Math.floor(prob * binCount);
    const bin = rawBin >= binCount ? binCount - 1 : rawBin;
    counts[bin] = counts[bin]! + 1;
    probSums[bin] = probSums[bin]! + prob;
    labelSums[bin] = labelSums[bin]! + (trials[i]!.label ? 1 : 0);
  }

  let ece = 0;
  for (let bin = 0; bin < binCount; bin++) {
    const count = counts[bin]!;
    if (count === 0) continue;
    ece += (count / trials.length) * Math.abs(probSums[bin]! / count - labelSums[bin]! / count);
  }
  return ece;
}

function evaluateOutOfFold(
  calibration: readonly LabelledTrial[],
  kFolds: number,
): { oofBrier: number; oofEce: number } {
  const folds = buildStratifiedFolds(calibration, kFolds);
  const oofTrials: LabelledTrial[] = [];
  const oofProbs: number[] = [];

  for (let foldIndex = 0; foldIndex < folds.length; foldIndex++) {
    const validation = folds[foldIndex]!;
    const train = folds.flatMap((bucket, index) => (index === foldIndex ? [] : bucket));
    const params = fitPlatt(train);
    for (const trial of validation) {
      oofTrials.push(trial);
      oofProbs.push(predictPlatt(trial.probability, params));
    }
  }

  return {
    oofBrier: computeBrierScore(oofTrials, oofProbs),
    oofEce: computeEce(oofTrials, oofProbs),
  };
}

export function runProbabilityCalibration(
  config: CalibrationRunConfig,
  calibration: readonly LabelledTrial[],
  heldOut: readonly LabelledTrial[],
): ProbabilityCalibrationReport {
  if (!config.preRegisteredBars.readScoresAsConfidence) {
    return {
      applied: false,
      reason: "readScoresAsConfidence is false",
      adopted: false,
    };
  }

  const { oofBrier, oofEce } = evaluateOutOfFold(calibration, config.dataset.kFolds);
  const finalParams = fitPlatt(calibration);
  const rawHoldoutProbs = heldOut.map((trial) => trial.probability);
  const calibratedHoldoutProbs = heldOut.map((trial) => predictPlatt(trial.probability, finalParams));

  const rawHoldoutBrier = computeBrierScore(heldOut, rawHoldoutProbs);
  const rawHoldoutEce = computeEce(heldOut, rawHoldoutProbs);
  const calibratedHoldoutBrier = computeBrierScore(heldOut, calibratedHoldoutProbs);
  const calibratedHoldoutEce = computeEce(heldOut, calibratedHoldoutProbs);
  const brierImprovement = rawHoldoutBrier - calibratedHoldoutBrier;
  const adopted = brierImprovement >= config.preRegisteredBars.mde;

  return {
    applied: true,
    method: "platt",
    intercept: finalParams.intercept,
    slope: finalParams.slope,
    oofBrier,
    oofEce,
    rawHoldoutBrier,
    rawHoldoutEce,
    calibratedHoldoutBrier,
    calibratedHoldoutEce,
    brierImprovement,
    adopted,
    reason: adopted
      ? `brier improvement ${brierImprovement.toFixed(4)} meets mde ${config.preRegisteredBars.mde}`
      : `brier improvement ${brierImprovement.toFixed(4)} is below mde ${config.preRegisteredBars.mde}`,
  };
}
