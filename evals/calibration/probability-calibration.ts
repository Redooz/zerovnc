import { buildStratifiedFolds } from "./kfold.ts";
import type {
  CalibrationDatasetConfig,
  CalibrationRunConfig,
  LabelledTrial,
  ProbabilityCalibrationReport,
} from "./types.ts";

const PROBABILITY_EPSILON = 1e-6;
const PLATT_MAX_ITERATIONS = 50;
const PLATT_CONVERGENCE_TOL = 1e-8;
const PLATT_L2 = 1e-4;
const PLATT_MIN_STEP = 1e-12;
const ECE_BIN_COUNT = 10;

interface PlattParams {
  readonly slope: number;
  readonly intercept: number;
}

interface PlattDerivatives {
  readonly gradSlope: number;
  readonly gradIntercept: number;
  readonly hAA: number;
  readonly hAB: number;
  readonly hBB: number;
}

function clampProbability(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid probability: ${String(value)} (must be finite)`);
  }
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

function log1pExp(value: number): number {
  return value >= 0 ? value + Math.log1p(Math.exp(-value)) : Math.log1p(Math.exp(value));
}

function plattLoss(xs: readonly number[], ys: readonly number[], slope: number, intercept: number): number {
  let total = 0;
  for (let i = 0; i < xs.length; i++) {
    const z = slope * xs[i]! + intercept;
    total += log1pExp(z) - ys[i]! * z;
  }
  const ridge = 0.5 * PLATT_L2 * ((slope - 1) * (slope - 1) + intercept * intercept);
  return total / xs.length + ridge;
}

function plattDerivatives(
  xs: readonly number[],
  ys: readonly number[],
  slope: number,
  intercept: number,
): PlattDerivatives {
  let gradSlope = 0;
  let gradIntercept = 0;
  let hAA = 0;
  let hAB = 0;
  let hBB = 0;
  const count = xs.length;

  for (let i = 0; i < count; i++) {
    const x = xs[i]!;
    const p = sigmoid(slope * x + intercept);
    const err = p - ys[i]!;
    const w = p * (1 - p);
    gradSlope += err * x;
    gradIntercept += err;
    hAA += w * x * x;
    hAB += w * x;
    hBB += w;
  }

  return {
    gradSlope: gradSlope / count + PLATT_L2 * (slope - 1),
    gradIntercept: gradIntercept / count + PLATT_L2 * intercept,
    hAA: hAA / count + PLATT_L2,
    hAB: hAB / count,
    hBB: hBB / count + PLATT_L2,
  };
}

function backtrackNewtonStep(
  xs: readonly number[],
  ys: readonly number[],
  params: PlattParams,
  dSlope: number,
  dIntercept: number,
): { readonly slope: number; readonly intercept: number; readonly delta: number } {
  const currentLoss = plattLoss(xs, ys, params.slope, params.intercept);
  let step = 1;
  while (step > PLATT_MIN_STEP) {
    const nextSlope = params.slope - step * dSlope;
    const nextIntercept = params.intercept - step * dIntercept;
    if (plattLoss(xs, ys, nextSlope, nextIntercept) <= currentLoss) {
      return {
        slope: nextSlope,
        intercept: nextIntercept,
        delta: Math.max(Math.abs(step * dSlope), Math.abs(step * dIntercept)),
      };
    }
    step *= 0.5;
  }
  return { slope: params.slope, intercept: params.intercept, delta: 0 };
}

function fitPlatt(trials: readonly LabelledTrial[]): PlattParams {
  let params: PlattParams = { slope: 1, intercept: 0 };
  if (trials.length === 0) return params;

  const xs = trials.map((trial) => logit(trial.probability));
  const ys = trials.map((trial) => (trial.label ? 1 : 0));

  for (let iteration = 0; iteration < PLATT_MAX_ITERATIONS; iteration++) {
    const d = plattDerivatives(xs, ys, params.slope, params.intercept);
    const det = d.hAA * d.hBB - d.hAB * d.hAB;
    const dSlope = (d.hBB * d.gradSlope - d.hAB * d.gradIntercept) / det;
    const dIntercept = (-d.hAB * d.gradSlope + d.hAA * d.gradIntercept) / det;
    const next = backtrackNewtonStep(xs, ys, params, dSlope, dIntercept);
    params = { slope: next.slope, intercept: next.intercept };
    if (next.delta < PLATT_CONVERGENCE_TOL) break;
  }
  return params;
}

function predictPlatt(probability: number, params: PlattParams): number {
  return sigmoid(params.slope * logit(probability) + params.intercept);
}

function assertMetricInputs(trials: readonly LabelledTrial[], probabilities: readonly number[]): void {
  if (trials.length !== probabilities.length) {
    throw new Error(`Length mismatch: ${trials.length} trials vs ${probabilities.length} probabilities`);
  }
  for (let i = 0; i < probabilities.length; i++) {
    const prob = probabilities[i]!;
    if (!Number.isFinite(prob) || prob < 0 || prob > 1) {
      throw new Error(`Invalid probability at index ${i}: ${String(prob)} (must be finite in [0, 1])`);
    }
  }
}

export function computeBrierScore(trials: readonly LabelledTrial[], probabilities: readonly number[]): number {
  assertMetricInputs(trials, probabilities);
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
  if (!Number.isInteger(binCount) || binCount <= 0) {
    throw new Error(`Invalid binCount: ${String(binCount)} (must be a positive integer)`);
  }
  assertMetricInputs(trials, probabilities);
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
  splitKey: CalibrationDatasetConfig["splitKey"],
): { oofBrier: number; oofEce: number } {
  const folds = buildStratifiedFolds(calibration, kFolds, splitKey);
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

  const { oofBrier, oofEce } = evaluateOutOfFold(calibration, config.dataset.kFolds, config.dataset.splitKey);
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
