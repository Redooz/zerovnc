import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeBrierScore,
  computeConfusion,
  computeEce,
  computeSegmentMetrics,
  evaluateAgreement,
  evaluateHoldoutOnce,
  parseCalibrationConfig,
  parseLabelledDataset,
  runCalibration,
  runProbabilityCalibration,
  runStratifiedKFold,
  validateSplits,
  type CalibrationRunConfig,
  type LabelledTrial,
  type PreRegisteredBars,
  type ScoredDataset,
} from "../../evals/calibration/index.ts";
import { createFrozen, hashCanonical, saveFrozen } from "../../evals/freeze/freeze-store.ts";

const FROZEN_VERSIONS = {
  rubricVersion: "rubric-v1",
  graderModel: "openai/gpt-5-mini",
  extractionVersion: "extract-v1",
  scoreMatrixVersion: "matrix-v1",
} as const;

const BASE_BARS: PreRegisteredBars = {
  minPrecision: 0.7,
  minRecall: 0.7,
  maxOverallAgreementDivergence: 0.25,
  maxFalsePositiveDivergence: 0.35,
  maxFalseNegativeDivergence: 0.35,
  falsePositiveCost: 1,
  falseNegativeCost: 1,
  mde: 0.05,
  readScoresAsConfidence: false,
};

function makeConfig(overrides: Partial<CalibrationRunConfig> = {}): CalibrationRunConfig {
  return {
    runId: "cal-run-1",
    gate: "verification",
    axisName: "supported_transition",
    frozenVersions: { ...FROZEN_VERSIONS },
    dataset: {
      minLabelledTrials: 80,
      kFolds: 4,
      splitKey: "sessionId",
      minDoubleLabelFraction: 0.2,
    },
    preRegisteredBars: { ...BASE_BARS },
    ...overrides,
  };
}

function makeTrial(overrides: Partial<LabelledTrial> & { id: string; split: LabelledTrial["split"] }): LabelledTrial {
  return {
    sessionId: `sess-${overrides.split}-${overrides.id}`,
    screenId: `scr-${overrides.split}-${overrides.id}`,
    label: true,
    probability: 0.8,
    blind: true,
    ...overrides,
  };
}

function buildWellBehavedDataset(config: CalibrationRunConfig = makeConfig()): ScoredDataset {
  const trials: LabelledTrial[] = [];

  for (let i = 0; i < 20; i++) {
    const label = i < 10;
    trials.push(
      makeTrial({
        id: `dev-${String(i).padStart(2, "0")}`,
        split: "rubric_dev",
        label,
        probability: label ? 0.85 : 0.15,
        secondaryLabel: i === 0 ? !label : label,
        segment: { app: i % 2 === 0 ? "dolibarr" : "openemr" },
      }),
    );
  }

  for (let i = 0; i < 40; i++) {
    const label = i < 20;
    trials.push(
      makeTrial({
        id: `cal-${String(i).padStart(2, "0")}`,
        split: "calibration",
        label,
        // Separation centered around 0.30 so tuned threshold beats 0.50 clearly.
        probability: label ? 0.35 + (i % 5) * 0.02 : 0.15 + (i % 5) * 0.02,
        segment: { app: i % 2 === 0 ? "dolibarr" : "openemr" },
      }),
    );
  }

  for (let i = 0; i < 20; i++) {
    const label = i < 10;
    trials.push(
      makeTrial({
        id: `hold-${String(i).padStart(2, "0")}`,
        split: "held_out",
        label,
        probability: label ? 0.38 : 0.18,
        segment: { app: i % 2 === 0 ? "dolibarr" : "openemr", locale: i % 4 === 0 ? "es_ES" : "en_US" },
      }),
    );
  }

  return {
    configRunId: config.runId,
    frozenVersions: { ...config.frozenVersions },
    trials,
  };
}

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "zerovnc-cal-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("calibration schema (zero defaults)", () => {
  it("accepts a complete valid config and dataset", () => {
    const config = makeConfig();
    expect(parseCalibrationConfig(config)).toEqual(config);
    const dataset = buildWellBehavedDataset(config);
    expect(parseLabelledDataset(dataset).trials).toHaveLength(80);
  });

  it("rejects omitting any required pre-registered bar", () => {
    const barKeys = Object.keys(BASE_BARS) as (keyof PreRegisteredBars)[];
    for (const key of barKeys) {
      const bars: Record<string, unknown> = { ...BASE_BARS };
      delete bars[key];
      expect(() => parseCalibrationConfig({ ...makeConfig(), preRegisteredBars: bars })).toThrow();
    }
  });

  it("rejects invalid ranges, whitespace, unknown keys, and floors below minimum", () => {
    expect(() => parseCalibrationConfig({ ...makeConfig(), runId: " cal-1" })).toThrow();
    expect(() => parseCalibrationConfig({ ...makeConfig(), axisName: "" })).toThrow();
    expect(() => parseCalibrationConfig({ ...makeConfig(), extra: true })).toThrow();
    expect(() =>
      parseCalibrationConfig(makeConfig({ dataset: { ...makeConfig().dataset, minLabelledTrials: 79 } })),
    ).toThrow();
    expect(() =>
      parseCalibrationConfig(makeConfig({ dataset: { ...makeConfig().dataset, kFolds: 2 } })),
    ).toThrow();
    expect(() =>
      parseCalibrationConfig(makeConfig({ dataset: { ...makeConfig().dataset, minDoubleLabelFraction: 0 } })),
    ).toThrow();
    expect(() =>
      parseCalibrationConfig(makeConfig({ preRegisteredBars: { ...BASE_BARS, minPrecision: 0 } })),
    ).toThrow();
    expect(() =>
      parseCalibrationConfig(makeConfig({ preRegisteredBars: { ...BASE_BARS, minRecall: 1.01 } })),
    ).toThrow();
    expect(() =>
      parseCalibrationConfig(makeConfig({ preRegisteredBars: { ...BASE_BARS, falsePositiveCost: 0 } })),
    ).toThrow();
    expect(() =>
      parseCalibrationConfig(makeConfig({ preRegisteredBars: { ...BASE_BARS, mde: 0 } })),
    ).toThrow();
    expect(() =>
      parseCalibrationConfig(makeConfig({ preRegisteredBars: { ...BASE_BARS, maxOverallAgreementDivergence: -0.1 } })),
    ).toThrow();
  });

  it("rejects out-of-range or non-finite trial probabilities", () => {
    const dataset = buildWellBehavedDataset();
    for (const badProbability of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      const bad = {
        ...dataset,
        trials: [{ ...dataset.trials[0]!, probability: badProbability }, ...dataset.trials.slice(1)],
      };
      expect(() => parseLabelledDataset(bad)).toThrow();
    }
  });
});

describe("validateSplits", () => {
  it("accepts disjoint blind dataset and computes order-independent manifest hash", () => {
    const config = makeConfig();
    const dataset = buildWellBehavedDataset(config);
    const first = validateSplits(config, dataset);
    const reversed = validateSplits(config, { ...dataset, trials: [...dataset.trials].reverse() });

    expect(first.rubricDev).toHaveLength(20);
    expect(first.calibration).toHaveLength(40);
    expect(first.heldOut).toHaveLength(20);
    expect(first.doubleLabelled).toHaveLength(20);
    expect(first.manifestHash).toBe(reversed.manifestHash);
  });

  it("rejects fewer than 80 trials and fewer than config.dataset.minLabelledTrials", () => {
    const config = makeConfig();
    const dataset = buildWellBehavedDataset(config);
    expect(() => validateSplits(config, { ...dataset, trials: dataset.trials.slice(0, 79) })).toThrow(
      /minimum required is 80/,
    );
    const stricter = makeConfig({ dataset: { ...config.dataset, minLabelledTrials: 90 } });
    expect(() => validateSplits(stricter, { ...dataset, configRunId: stricter.runId })).toThrow(
      /minimum required is 90/,
    );
  });

  it("rejects duplicate trial ids", () => {
    const config = makeConfig();
    const dataset = buildWellBehavedDataset(config);
    const trials = dataset.trials.map((trial, index) => (index === 1 ? { ...trial, id: dataset.trials[0]!.id } : trial));
    expect(() => validateSplits(config, { ...dataset, trials })).toThrow(/Duplicate trial id/);
  });

  it("rejects sessionId and screenId leaks across all three splits regardless of splitKey", () => {
    const config = makeConfig({ dataset: { ...makeConfig().dataset, splitKey: "sessionId" } });
    const base = buildWellBehavedDataset(config);

    const sessionLeak = base.trials.map((trial) =>
      trial.id === "hold-00" ? { ...trial, sessionId: base.trials[0]!.sessionId } : trial,
    );
    expect(() => validateSplits(config, { ...base, trials: sessionLeak })).toThrow(/sessionId.*rubric_dev.*held_out/);

    const screenLeak = base.trials.map((trial) =>
      trial.id === "hold-00" ? { ...trial, screenId: "scr-calibration-cal-00" } : trial,
    );
    expect(() => validateSplits(config, { ...base, trials: screenLeak })).toThrow(/screenId.*calibration.*held_out/);
  });

  it("rejects empty splits, frozen version drift, configRunId mismatch, non-blind labels, and low double-label fraction", () => {
    const config = makeConfig();
    const base = buildWellBehavedDataset(config);

    const noHoldout = base.trials.map((trial) =>
      trial.split === "held_out" ? { ...trial, split: "calibration" as const } : trial,
    );
    expect(() => validateSplits(config, { ...base, trials: noHoldout })).toThrow(/must be non-empty/);

    expect(() =>
      validateSplits(config, {
        ...base,
        frozenVersions: { ...base.frozenVersions, rubricVersion: "rubric-v2" },
      }),
    ).toThrow(/Frozen version drift/);

    expect(() => validateSplits(config, { ...base, configRunId: "other-run" })).toThrow(/configRunId/);

    const nonBlind = base.trials.map((trial, index) => (index === 0 ? { ...trial, blind: false } : trial));
    expect(() => validateSplits(config, { ...base, trials: nonBlind })).toThrow(/Non-blind/);

    const fewDouble = base.trials.map((trial, index) => ({
      ...trial,
      secondaryLabel: index < 5 ? trial.label : undefined,
    }));
    expect(() => validateSplits(config, { ...base, trials: fewDouble })).toThrow(/Double-labeled fraction/);
  });
});

describe("metrics & segment safety", () => {
  it("computes confusion counts, null precision/recall, errorCost, and rejects bad thresholds", () => {
    const trials: LabelledTrial[] = [
      makeTrial({ id: "t1", split: "held_out", label: true, probability: 0.9 }),
      makeTrial({ id: "t2", split: "held_out", label: false, probability: 0.6 }),
      makeTrial({ id: "t3", split: "held_out", label: true, probability: 0.5 }),
      makeTrial({ id: "t4", split: "held_out", label: false, probability: 0.2 }),
    ];
    const counts = computeConfusion(trials, 0.5, { falsePositiveCost: 2, falseNegativeCost: 5 });
    expect(counts).toEqual({ tp: 2, fp: 1, tn: 1, fn: 0, precision: 2 / 3, recall: 1, errorCost: 2 });

    const allNegPredicted = computeConfusion(trials, 1.0, { falsePositiveCost: 1, falseNegativeCost: 3 });
    expect(allNegPredicted.precision).toBeNull();
    expect(allNegPredicted.recall).toBe(0);
    expect(allNegPredicted.errorCost).toBe(6);

    const noPositives = computeConfusion(
      [makeTrial({ id: "n1", split: "held_out", label: false, probability: 0.1 })],
      0.5,
      { falsePositiveCost: 1, falseNegativeCost: 1 },
    );
    expect(noPositives.recall).toBeNull();

    expect(() => computeConfusion(trials, 1.2, BASE_BARS)).toThrow(/Invalid threshold/);
  });

  it("handles prototype-named segment keys and values safely", () => {
    const segment = JSON.parse('{"__proto__":"constructor","app":"dolibarr"}') as Record<string, string>;
    const trials = [
      makeTrial({ id: "s1", split: "held_out", label: true, probability: 0.9, segment }),
      makeTrial({ id: "s2", split: "held_out", label: false, probability: 0.1, segment: { app: "dolibarr" } }),
    ];
    const segments = computeSegmentMetrics(trials, 0.5, BASE_BARS);
    expect(segments.map((entry) => `${entry.segmentKey}=${entry.segmentValue}`)).toEqual([
      "__proto__=constructor",
      "app=dolibarr",
    ]);
    expect(segments[0]?.trialCount).toBe(1);
    expect(segments[1]?.confusion.tp).toBe(1);
    expect(segments[1]?.confusion.tn).toBe(1);
  });
});

describe("agreement stage", () => {
  it("computes inter-expert ceiling, directional divergence, and disagreements without penalizing above ceiling", () => {
    const config = makeConfig({
      preRegisteredBars: {
        ...BASE_BARS,
        maxOverallAgreementDivergence: 0.05,
        maxFalsePositiveDivergence: 0.3,
        maxFalseNegativeDivergence: 0.3,
      },
    });
    const rubricDev: LabelledTrial[] = [
      makeTrial({ id: "d1", split: "rubric_dev", label: true, probability: 0.9 }),
      makeTrial({ id: "d2", split: "rubric_dev", label: false, probability: 0.1 }),
      makeTrial({ id: "d3", split: "rubric_dev", label: true, probability: 0.2 }),
      makeTrial({ id: "d4", split: "rubric_dev", label: false, probability: 0.8 }),
    ];
    const doubleLabelled: LabelledTrial[] = [
      makeTrial({ id: "dl1", split: "rubric_dev", label: true, secondaryLabel: true }),
      makeTrial({ id: "dl2", split: "rubric_dev", label: true, secondaryLabel: false }),
    ];
    const report = evaluateAgreement(config, rubricDev, doubleLabelled);
    expect(report.interExpertCeiling).toBe(0.5);
    expect(report.overallAgreement).toBe(0.5);
    expect(report.overallGap).toBe(0);
    expect(report.falsePositiveRate).toBe(0.5);
    expect(report.falseNegativeRate).toBe(0.5);
    expect(report.passed).toBe(false);
    expect(report.reasons).toHaveLength(2);
    expect(report.disagreements).toEqual([
      {
        trialId: "d3",
        sessionId: "sess-rubric_dev-d3",
        screenId: "scr-rubric_dev-d3",
        label: true,
        predicted: false,
        probability: 0.2,
        direction: "false_negative",
        triageCategory: null,
      },
      {
        trialId: "d4",
        sessionId: "sess-rubric_dev-d4",
        screenId: "scr-rubric_dev-d4",
        label: false,
        predicted: true,
        probability: 0.8,
        direction: "false_positive",
        triageCategory: null,
      },
    ]);
  });

  it("halts calibration before k-fold or holdout marker creation when agreement fails", () => {
    withTempDir((dir) => {
      const markerPath = join(dir, "holdout.marker.json");
      const config = makeConfig({
        preRegisteredBars: { ...BASE_BARS, maxFalseNegativeDivergence: 0.1 },
      });
      const base = buildWellBehavedDataset(config);
      const degraded = {
        ...base,
        trials: base.trials.map((trial) =>
          trial.split === "rubric_dev" && trial.label ? { ...trial, probability: 0.1 } : trial,
        ),
      };
      const report = runCalibration({ config, dataset: degraded, markerPath });
      expect(report.status).toBe("halted_agreement");
      expect(report.kfold).toBeNull();
      expect(report.holdout).toBeNull();
      expect(report.probabilityCalibration).toBeNull();
      expect(report.segmentMetrics).toEqual([]);
      expect(existsSync(markerPath)).toBe(false);
    });
  });
});

describe("stratified k-fold stage", () => {
  it("filters by precision/recall minimums, ranks by error cost, and tracks infeasible folds without relaxing", () => {
    const config = makeConfig({
      dataset: { ...makeConfig().dataset, kFolds: 3 },
      preRegisteredBars: {
        ...BASE_BARS,
        minPrecision: 1,
        minRecall: 1,
        falsePositiveCost: 1,
        falseNegativeCost: 5,
      },
    });
    const calibration: LabelledTrial[] = [
      makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.9 }),
      makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.8 }),
      makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.2 }),
      makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.3 }),
      makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.4 }),
    ];
    // Fold 2 omits p3 (prob 0.2), so its training set has positives {0.8, 0.9} and negatives {0.1, 0.3, 0.4} -> feasible at 0.5.
    // Folds 0 and 1 include p3 (0.2) < negatives (0.3, 0.4) -> infeasible at minPrecision=1 & minRecall=1.
    const report = runStratifiedKFold(config, calibration, [0.25, 0.5, 0.75]);
    expect(report.feasibleFoldCount).toBe(1);
    expect(report.infeasibleFoldCount).toBe(2);
    expect(report.selectedThreshold).toBe(0.5);
    expect(report.folds.filter((fold) => !fold.feasible)).toHaveLength(2);
  });

  it("returns null selectedThreshold when every fold is infeasible", () => {
    const config = makeConfig({
      dataset: { ...makeConfig().dataset, kFolds: 3 },
      preRegisteredBars: { ...BASE_BARS, minPrecision: 1, minRecall: 1 },
    });
    const calibration: LabelledTrial[] = [
      makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.1 }),
      makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.1 }),
      makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.1 }),
      makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.9 }),
      makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.9 }),
      makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.9 }),
    ];
    const report = runStratifiedKFold(config, calibration);
    expect(report.feasibleFoldCount).toBe(0);
    expect(report.infeasibleFoldCount).toBe(3);
    expect(report.selectedThreshold).toBeNull();
  });

  it("rejects stratification when class count is smaller than kFolds", () => {
    const config = makeConfig({ dataset: { ...makeConfig().dataset, kFolds: 4 } });
    const calibration = [
      makeTrial({ id: "p1", split: "calibration", label: true }),
      makeTrial({ id: "n1", split: "calibration", label: false }),
    ];
    expect(() => runStratifiedKFold(config, calibration)).toThrow(/stratified folds/);
  });

  it("prefers threshold closer to 0.50 when error cost ties, then lower threshold", () => {
    const config = makeConfig({
      dataset: { ...makeConfig().dataset, kFolds: 3 },
      preRegisteredBars: { ...BASE_BARS, minPrecision: 0.5, minRecall: 0.5 },
    });
    const calibration = [
      makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.9 }),
      makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.9 }),
      makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.9 }),
      makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.1 }),
    ];
    const report = runStratifiedKFold(config, calibration, [0.3, 0.7, 0.4, 0.6]);
    expect(report.selectedThreshold).toBe(0.4);
  });
});

describe("holdout one-shot & MDE gate", () => {
  it("adopts tuned threshold when meeting minimums and MDE, and refuses a second run", () => {
    withTempDir((dir) => {
      const markerPath = join(dir, "holdout.marker.json");
      const config = makeConfig();
      const dataset = buildWellBehavedDataset(config);
      const report = runCalibration({
        config,
        dataset,
        markerPath,
        recordedAt: "2026-12-29T00:00:00.000Z",
      });

      expect(report.status).toBe("passed");
      expect(report.holdout?.adopted).toBe("tuned");
      expect(report.holdout?.adoptedThreshold).not.toBe(0.5);
      expect(report.holdout?.improvement).toBeGreaterThanOrEqual(config.preRegisteredBars.mde);
      expect(existsSync(markerPath)).toBe(true);

      expect(() => runCalibration({ config, dataset, markerPath })).toThrow(/already confirmed/);
    });
  });

  it("retains default 0.50 when tuned improvement is below MDE or candidate is null", () => {
    const config = makeConfig({ preRegisteredBars: { ...BASE_BARS, mde: 0.25 } });
    const heldOut = [
      makeTrial({ id: "h1", split: "held_out", label: true, probability: 0.8 }),
      makeTrial({ id: "h2", split: "held_out", label: true, probability: 0.45 }),
      makeTrial({ id: "h3", split: "held_out", label: false, probability: 0.2 }),
      makeTrial({ id: "h4", split: "held_out", label: false, probability: 0.1 }),
      makeTrial({ id: "h5", split: "held_out", label: false, probability: 0.1 }),
    ];
    const belowMde = evaluateHoldoutOnce(config, heldOut, 0.4, { configHash: "hash-1" });
    expect(belowMde.improvement).toBeCloseTo(0.2, 6);
    expect(belowMde.adopted).toBe("default_0.50");
    expect(belowMde.adoptedThreshold).toBe(0.5);

    const noCandidate = evaluateHoldoutOnce(config, heldOut, null, { configHash: "hash-1" });
    expect(noCandidate.tunedMetrics).toBeNull();
    expect(noCandidate.improvement).toBe(0);
    expect(noCandidate.adopted).toBe("default_0.50");
  });

  it("rejects hash mismatch and frozen config drift before evaluating holdout or writing marker", () => {
    withTempDir((dir) => {
      const markerPath = join(dir, "holdout.marker.json");
      const frozenPath = join(dir, "frozen.json");
      const config = makeConfig();
      const dataset = buildWellBehavedDataset(config);
      const splits = validateSplits(config, dataset);
      const frozen = createFrozen(
        {
          datasetHash: hashCanonical(dataset.trials),
          splitManifestHash: splits.manifestHash,
          models: { grader: config.frozenVersions.graderModel },
          prompts: { rubric: config.frozenVersions.rubricVersion },
          rubricVersion: "rubric-OLD",
          extractionVersion: config.frozenVersions.extractionVersion,
          scoreMatrixVersion: config.frozenVersions.scoreMatrixVersion,
        },
        { version: "1", frozenAt: "2026-12-29T00:00:00.000Z" },
      );
      saveFrozen(frozenPath, frozen);

      expect(() =>
        evaluateHoldoutOnce(config, splits.heldOut, 0.4, {
          configHash: "abc",
          expectedConfigHash: "def",
          markerPath,
        }),
      ).toThrow(/hash mismatch/);
      expect(existsSync(markerPath)).toBe(false);

      expect(() =>
        evaluateHoldoutOnce(config, splits.heldOut, 0.4, {
          configHash: "abc",
          frozenConfigPath: frozenPath,
          markerPath,
        }),
      ).toThrow(/Frozen config mismatch/);
      expect(existsSync(markerPath)).toBe(false);
    });
  });
});

describe("optional probability calibration (Platt + Brier + ECE)", () => {
  it("skips calibration when readScoresAsConfidence is false", () => {
    const config = makeConfig({ preRegisteredBars: { ...BASE_BARS, readScoresAsConfidence: false } });
    const dataset = buildWellBehavedDataset(config);
    const splits = validateSplits(config, dataset);
    expect(runProbabilityCalibration(config, splits.calibration, splits.heldOut)).toEqual({
      applied: false,
      reason: "readScoresAsConfidence is false",
      adopted: false,
    });
  });

  it("fits Platt scaling out-of-fold and adopts when holdout Brier improvement meets MDE", () => {
    const config = makeConfig({
      preRegisteredBars: { ...BASE_BARS, readScoresAsConfidence: true, mde: 0.05 },
    });
    const calibration: LabelledTrial[] = [];
    const heldOut: LabelledTrial[] = [];
    for (let i = 0; i < 24; i++) {
      const label = i < 12;
      // Deliberately inverted/miscalibrated probabilities so Platt fixes them strongly.
      calibration.push(
        makeTrial({ id: `pc-${i}`, split: "calibration", label, probability: label ? 0.2 : 0.8 }),
      );
      heldOut.push(makeTrial({ id: `ph-${i}`, split: "held_out", label, probability: label ? 0.2 : 0.8 }));
    }
    const report = runProbabilityCalibration(config, calibration, heldOut);
    expect(report.applied).toBe(true);
    if (!report.applied) throw new Error("expected applied report");
    expect(report.method).toBe("platt");
    expect(report.rawHoldoutBrier).toBeCloseTo(0.64, 6);
    expect(report.calibratedHoldoutBrier).toBeLessThan(report.rawHoldoutBrier);
    expect(report.brierImprovement).toBeGreaterThanOrEqual(0.05);
    expect(report.adopted).toBe(true);
    expect(report.oofEce).toBeGreaterThanOrEqual(0);
    expect(report.rawHoldoutEce).toBeCloseTo(0.8, 6);
  });

  it("handles empty inputs for Brier score and ECE", () => {
    expect(computeBrierScore([], [])).toBe(0);
    expect(computeEce([], [])).toBe(0);
  });
});
