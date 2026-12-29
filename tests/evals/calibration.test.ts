import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildStratifiedFolds,
  compareText,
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
import { createFrozen, saveFrozen } from "../../evals/freeze/freeze-store.ts";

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

function writeMatchingFrozen(
  frozenPath: string,
  config: CalibrationRunConfig,
  datasetHash: string,
  splitManifestHash: string,
  overrides: Partial<{
    rubricVersion: string;
    extractionVersion: string;
    scoreMatrixVersion: string;
    datasetHash: string;
    splitManifestHash: string;
    models: Readonly<Record<string, string>>;
  }> = {},
): void {
  const frozen = createFrozen(
    {
      datasetHash: overrides.datasetHash ?? datasetHash,
      splitManifestHash: overrides.splitManifestHash ?? splitManifestHash,
      models: overrides.models ?? { grader: config.frozenVersions.graderModel },
      prompts: { rubric: config.frozenVersions.rubricVersion },
      rubricVersion: overrides.rubricVersion ?? config.frozenVersions.rubricVersion,
      extractionVersion: overrides.extractionVersion ?? config.frozenVersions.extractionVersion,
      scoreMatrixVersion: overrides.scoreMatrixVersion ?? config.frozenVersions.scoreMatrixVersion,
    },
    { version: "1", frozenAt: "2026-12-29T00:00:00.000Z" },
  );
  saveFrozen(frozenPath, frozen);
}

describe("calibration schema (zero defaults)", () => {
  it("accepts a complete valid config and dataset including optional grounding margin", () => {
    const config = makeConfig({ gate: "grounding" });
    expect(parseCalibrationConfig(config)).toEqual(config);
    const dataset = buildWellBehavedDataset(config);
    const withMargin = {
      ...dataset,
      trials: dataset.trials.map((trial, index) => (index === 0 ? { ...trial, margin: 0.4 } : trial)),
    };
    expect(parseLabelledDataset(withMargin).trials[0]?.margin).toBe(0.4);
  });

  it("rejects omitting any required pre-registered bar", () => {
    const barKeys: readonly (keyof PreRegisteredBars)[] = [
      "minPrecision",
      "minRecall",
      "maxOverallAgreementDivergence",
      "maxFalsePositiveDivergence",
      "maxFalseNegativeDivergence",
      "falsePositiveCost",
      "falseNegativeCost",
      "mde",
      "readScoresAsConfidence",
    ];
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

  it("rejects out-of-range or non-finite trial probabilities and margins", () => {
    const dataset = buildWellBehavedDataset();
    for (const bad of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        parseLabelledDataset({
          ...dataset,
          trials: [{ ...dataset.trials[0]!, probability: bad }, ...dataset.trials.slice(1)],
        }),
      ).toThrow();
      expect(() =>
        parseLabelledDataset({
          ...dataset,
          trials: [{ ...dataset.trials[0]!, margin: bad }, ...dataset.trials.slice(1)],
        }),
      ).toThrow();
    }
  });
});

describe("validateSplits", () => {
  it("accepts disjoint blind dataset, order-independent manifest/dataset hashes, and excludes held_out from agreementDoubleLabelled", () => {
    const config = makeConfig();
    const dataset = buildWellBehavedDataset(config);
    const withHoldoutSecondary: ScoredDataset = {
      ...dataset,
      trials: dataset.trials.map((trial) =>
        trial.id === "hold-00" ? { ...trial, secondaryLabel: !trial.label } : trial,
      ),
    };
    const first = validateSplits(config, withHoldoutSecondary);
    const reversed = validateSplits(config, {
      ...withHoldoutSecondary,
      trials: [...withHoldoutSecondary.trials].reverse(),
    });

    expect(first.rubricDev).toHaveLength(20);
    expect(first.calibration).toHaveLength(40);
    expect(first.heldOut).toHaveLength(20);
    expect(first.doubleLabelled).toHaveLength(21);
    expect(first.agreementDoubleLabelled).toHaveLength(20);
    expect(first.manifestHash).toBe(reversed.manifestHash);
    expect(first.datasetHash).toBe(reversed.datasetHash);
  });

  it("accepts exact double-label fraction boundary", () => {
    const config = makeConfig({ dataset: { ...makeConfig().dataset, minDoubleLabelFraction: 0.25 } });
    const dataset = buildWellBehavedDataset(config);
    expect(dataset.trials.filter((t) => t.secondaryLabel !== undefined)).toHaveLength(20);
    expect(validateSplits(config, dataset).doubleLabelled).toHaveLength(20);
  });

  it("changes datasetHash when label or probability changes without altering manifestHash", () => {
    const config = makeConfig();
    const dataset = buildWellBehavedDataset(config);
    const base = validateSplits(config, dataset);
    const flippedLabel = validateSplits(config, {
      ...dataset,
      trials: dataset.trials.map((t, i) => (i === 0 ? { ...t, label: !t.label } : t)),
    });
    const shiftedProb = validateSplits(config, {
      ...dataset,
      trials: dataset.trials.map((t, i) => (i === 0 ? { ...t, probability: 0.42 } : t)),
    });

    expect(flippedLabel.manifestHash).toBe(base.manifestHash);
    expect(flippedLabel.datasetHash).not.toBe(base.datasetHash);
    expect(shiftedProb.manifestHash).toBe(base.manifestHash);
    expect(shiftedProb.datasetHash).not.toBe(base.datasetHash);
  });

  it("rejects fewer than 80 trials, duplicate ids, cross-split leaks, empty splits, drift, non-blind, and low double-label fraction", () => {
    const config = makeConfig();
    const base = buildWellBehavedDataset(config);

    expect(() => validateSplits(config, { ...base, trials: base.trials.slice(0, 79) })).toThrow(
      /minimum required is 80/,
    );
    const stricter = makeConfig({ dataset: { ...config.dataset, minLabelledTrials: 90 } });
    expect(() => validateSplits(stricter, { ...base, configRunId: stricter.runId })).toThrow(
      /minimum required is 90/,
    );
    expect(() =>
      validateSplits(config, {
        ...base,
        trials: base.trials.map((t, i) => (i === 1 ? { ...t, id: base.trials[0]!.id } : t)),
      }),
    ).toThrow(/Duplicate trial id/);
    expect(() =>
      validateSplits(config, {
        ...base,
        trials: base.trials.map((t) => (t.id === "hold-00" ? { ...t, sessionId: base.trials[0]!.sessionId } : t)),
      }),
    ).toThrow(/sessionId.*rubric_dev.*held_out/);
    expect(() =>
      validateSplits(config, {
        ...base,
        trials: base.trials.map((t) => (t.id === "hold-00" ? { ...t, screenId: "scr-calibration-cal-00" } : t)),
      }),
    ).toThrow(/screenId.*calibration.*held_out/);
    expect(() =>
      validateSplits(config, {
        ...base,
        trials: base.trials.map((t) => (t.split === "held_out" ? { ...t, split: "calibration" as const } : t)),
      }),
    ).toThrow(/must be non-empty/);
    expect(() =>
      validateSplits(config, {
        ...base,
        trials: base.trials.map((t) => (t.split === "calibration" ? { ...t, split: "rubric_dev" as const } : t)),
      }),
    ).toThrow(/must be non-empty/);
    expect(() =>
      validateSplits(config, {
        ...base,
        trials: base.trials.map((t) => (t.split === "rubric_dev" ? { ...t, split: "calibration" as const } : t)),
      }),
    ).toThrow(/must be non-empty/);
    for (const drift of [
      { rubricVersion: "rubric-v2" },
      { graderModel: "other/model" },
      { extractionVersion: "extract-v2" },
      { scoreMatrixVersion: "matrix-v2" },
    ]) {
      expect(() =>
        validateSplits(config, { ...base, frozenVersions: { ...base.frozenVersions, ...drift } }),
      ).toThrow(/Frozen version drift/);
    }
    expect(() => validateSplits(config, { ...base, configRunId: "other-run" })).toThrow(/configRunId/);
    expect(() =>
      validateSplits(config, {
        ...base,
        trials: base.trials.map((t, i) => (i === 0 ? { ...t, blind: false } : t)),
      }),
    ).toThrow(/Non-blind/);
    expect(() =>
      validateSplits(config, {
        ...base,
        trials: base.trials.map((t, i) => ({ ...t, secondaryLabel: i < 15 ? t.label : undefined })),
      }),
    ).toThrow(/Double-labeled fraction/);
  });
});

describe("metrics & segment safety", () => {
  it("computes confusion counts, margin filtering, null precision/recall, compareText, and rejects bad thresholds", () => {
    expect(compareText("a", "b")).toBe(-1);
    expect(compareText("b", "a")).toBe(1);
    expect(compareText("a", "a")).toBe(0);

    const trials: LabelledTrial[] = [
      makeTrial({ id: "t1", split: "held_out", label: true, probability: 0.9, margin: 0.4 }),
      makeTrial({ id: "t2", split: "held_out", label: false, probability: 0.6, margin: 0.1 }),
      makeTrial({ id: "t3", split: "held_out", label: true, probability: 0.5 }),
      makeTrial({ id: "t4", split: "held_out", label: false, probability: 0.2, margin: 0.8 }),
    ];
    expect(computeConfusion(trials, 0.5, { falsePositiveCost: 2, falseNegativeCost: 5 })).toEqual({
      tp: 2,
      fp: 1,
      tn: 1,
      fn: 0,
      precision: 2 / 3,
      recall: 1,
      errorCost: 2,
    });
    expect(computeConfusion(trials, 0.5, { falsePositiveCost: 2, falseNegativeCost: 5 }, 0.3)).toEqual({
      tp: 2,
      fp: 0,
      tn: 2,
      fn: 0,
      precision: 1,
      recall: 1,
      errorCost: 0,
    });
    expect(computeConfusion(trials, 0.5, { falsePositiveCost: 2, falseNegativeCost: 5 }, 0.4)).toEqual({
      tp: 2,
      fp: 0,
      tn: 2,
      fn: 0,
      precision: 1,
      recall: 1,
      errorCost: 0,
    });
    expect(computeConfusion(trials, 0.5, { falsePositiveCost: 2, falseNegativeCost: 5 }, 0.41)).toEqual({
      tp: 1,
      fp: 0,
      tn: 2,
      fn: 1,
      precision: 1,
      recall: 0.5,
      errorCost: 5,
    });
    expect(computeConfusion(trials, 0, BASE_BARS, 0).tp).toBe(2);
    expect(computeConfusion(trials, 1, BASE_BARS, 1).tp).toBe(0);
    expect(() => computeConfusion(trials, 1.2, BASE_BARS)).toThrow(/Invalid threshold/);
    expect(() => computeConfusion(trials, -0.01, BASE_BARS)).toThrow(/Invalid threshold/);
    expect(() => computeConfusion(trials, 0.5, BASE_BARS, -0.1)).toThrow(/Invalid threshold/);
    expect(() => computeConfusion(trials, 0.5, BASE_BARS, Number.NaN)).toThrow(/Invalid threshold/);
    expect(computeConfusion(trials, 1.0, { falsePositiveCost: 1, falseNegativeCost: 3 }).precision).toBeNull();
    expect(
      computeConfusion([makeTrial({ id: "n1", split: "held_out", label: false, probability: 0.1 })], 0.5, BASE_BARS)
        .recall,
    ).toBeNull();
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
    expect(report.disagreements).toHaveLength(2);
  });

  it("halts on overallGap alone, propagates agreementThreshold, and reports null rates on missing classes", () => {
    const config = makeConfig({
      preRegisteredBars: {
        ...BASE_BARS,
        maxOverallAgreementDivergence: 0.1,
        maxFalsePositiveDivergence: 1,
        maxFalseNegativeDivergence: 1,
      },
    });
    const rubricDev: LabelledTrial[] = [
      makeTrial({ id: "d1", split: "rubric_dev", label: true, probability: 0.6 }),
      makeTrial({ id: "d2", split: "rubric_dev", label: false, probability: 0.2 }),
    ];
    const doubleLabelled: LabelledTrial[] = [
      makeTrial({ id: "dl1", split: "rubric_dev", label: true, secondaryLabel: true }),
    ];
    const haltedOverall = evaluateAgreement(config, rubricDev, doubleLabelled, 0.7);
    expect(haltedOverall.threshold).toBe(0.7);
    expect(haltedOverall.overallAgreement).toBe(0.5);
    expect(haltedOverall.overallGap).toBe(0.5);
    expect(haltedOverall.passed).toBe(false);
    expect(haltedOverall.reasons).toEqual(["overall agreement gap 0.5000 exceeds max 0.1"]);

    const noNegatives = evaluateAgreement(config, [makeTrial({ id: "p", split: "rubric_dev", label: true })], []);
    expect(noNegatives.interExpertCeiling).toBeNull();
    expect(noNegatives.overallGap).toBeNull();
    expect(noNegatives.falsePositiveRate).toBeNull();
    expect(noNegatives.passed).toBe(false);
    expect(noNegatives.reasons).toContain("inter-expert ceiling cannot be measured (0 double-labelled trials)");
    expect(noNegatives.reasons).toContain("false-positive divergence unmeasurable (no negative rubric_dev trials)");

    const noPositives = evaluateAgreement(config, [makeTrial({ id: "n", split: "rubric_dev", label: false })], []);
    expect(noPositives.falseNegativeRate).toBeNull();
    expect(noPositives.passed).toBe(false);
    expect(noPositives.reasons).toContain("false-negative divergence unmeasurable (no positive rubric_dev trials)");

    const boundaryConfig = makeConfig({
      preRegisteredBars: {
        ...BASE_BARS,
        maxOverallAgreementDivergence: 0.25,
        maxFalsePositiveDivergence: 0.5,
        maxFalseNegativeDivergence: 0.5,
      },
    });
    const boundaryTrials: LabelledTrial[] = [
      makeTrial({ id: "b1", split: "rubric_dev", label: true, probability: 0.5 }),
      makeTrial({ id: "b2", split: "rubric_dev", label: true, probability: 0.49 }),
      makeTrial({ id: "b3", split: "rubric_dev", label: false, probability: 0.5 }),
      makeTrial({ id: "b4", split: "rubric_dev", label: false, probability: 0.1 }),
    ];
    const boundaryDouble: LabelledTrial[] = [
      makeTrial({ id: "bd1", split: "rubric_dev", label: true, secondaryLabel: true }),
      makeTrial({ id: "bd2", split: "rubric_dev", label: true, secondaryLabel: true }),
      makeTrial({ id: "bd3", split: "rubric_dev", label: true, secondaryLabel: true }),
      makeTrial({ id: "bd4", split: "rubric_dev", label: true, secondaryLabel: false }),
    ];
    const exactBoundary = evaluateAgreement(boundaryConfig, boundaryTrials, boundaryDouble, 0.5);
    expect(exactBoundary.interExpertCeiling).toBe(0.75);
    expect(exactBoundary.overallAgreement).toBe(0.5);
    expect(exactBoundary.overallGap).toBeCloseTo(0.25, 6);
    expect(exactBoundary.falsePositiveRate).toBeCloseTo(0.5, 6);
    expect(exactBoundary.falseNegativeRate).toBeCloseTo(0.5, 6);
    expect(exactBoundary.passed).toBe(true);
    expect(exactBoundary.disagreements.map((d) => d.direction)).toEqual(["false_negative", "false_positive"]);
  });

  it("fails closed with halted_agreement when secondaryLabel exists only on held_out", () => {
    withTempDir((dir) => {
      const markerPath = join(dir, "holdout-only-dl.marker.json");
      const config = makeConfig();
      const base = buildWellBehavedDataset(config);
      const heldOutOnlyDouble: ScoredDataset = {
        ...base,
        trials: base.trials.map((trial) => ({
          ...trial,
          secondaryLabel: trial.split === "held_out" ? trial.label : undefined,
        })),
      };
      const report = runCalibration({ config, dataset: heldOutOnlyDouble, markerPath });
      expect(report.status).toBe("halted_agreement");
      expect(report.agreement.doubleLabelledCount).toBe(0);
      expect(report.agreement.interExpertCeiling).toBeNull();
      expect(report.agreement.overallGap).toBeNull();
      expect(report.agreement.reasons).toContain("inter-expert ceiling cannot be measured (0 double-labelled trials)");
      expect(report.holdout).toBeNull();
      expect(existsSync(markerPath)).toBe(false);
    });
  });

  it("excludes held_out secondaryLabel from Stage B ceiling and halts before holdout marker creation", () => {
    withTempDir((dir) => {
      const markerPath = join(dir, "holdout.marker.json");
      const config = makeConfig({
        preRegisteredBars: { ...BASE_BARS, maxFalseNegativeDivergence: 0.1 },
      });
      const base = buildWellBehavedDataset(config);
      const degraded: ScoredDataset = {
        ...base,
        trials: base.trials.map((trial) => {
          if (trial.split === "rubric_dev" && trial.label) return { ...trial, probability: 0.1 };
          if (trial.split === "held_out") return { ...trial, secondaryLabel: !trial.label };
          return trial;
        }),
      };
      const report = runCalibration({ config, dataset: degraded, markerPath });
      expect(report.status).toBe("halted_agreement");
      expect(report.agreement.doubleLabelledCount).toBe(20);
      expect(report.agreement.interExpertCeiling).toBe(0.95);
      expect(report.counts.doubleLabelled).toBe(40);
      expect(report.kfold).toBeNull();
      expect(report.holdout).toBeNull();
      expect(report.probabilityCalibration).toBeNull();
      expect(report.segmentMetrics).toEqual([]);
      expect(existsSync(markerPath)).toBe(false);
    });
  });
});

describe("group-stratified k-fold stage", () => {
  it("keeps trials sharing splitKey in the same fold and rejects fewer groups or missing fold class", () => {
    const grouped: LabelledTrial[] = [
      makeTrial({ id: "a1", sessionId: "sA", split: "calibration", label: true, probability: 0.9 }),
      makeTrial({ id: "a2", sessionId: "sA", split: "calibration", label: true, probability: 0.8 }),
      makeTrial({ id: "b1", sessionId: "sB", split: "calibration", label: true, probability: 0.7 }),
      makeTrial({ id: "c1", sessionId: "sC", split: "calibration", label: true, probability: 0.6 }),
      makeTrial({ id: "d1", sessionId: "sD", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "e1", sessionId: "sE", split: "calibration", label: false, probability: 0.2 }),
      makeTrial({ id: "f1", sessionId: "sF", split: "calibration", label: false, probability: 0.3 }),
    ];
    const folds = buildStratifiedFolds(grouped, 3, "sessionId");
    const foldIndexOfA1 = folds.findIndex((f) => f.some((t) => t.id === "a1"));
    const foldIndexOfA2 = folds.findIndex((f) => f.some((t) => t.id === "a2"));
    expect(foldIndexOfA1).toBe(foldIndexOfA2);

    expect(() =>
      buildStratifiedFolds(
        [
          makeTrial({ id: "g1", sessionId: "s1", split: "calibration", label: true }),
          makeTrial({ id: "g2", sessionId: "s1", split: "calibration", label: false }),
        ],
        2,
        "sessionId",
      ),
    ).toThrow(/groups/);

    expect(() =>
      buildStratifiedFolds(
        [
          makeTrial({ id: "x1", sessionId: "s1", split: "calibration", label: true }),
          makeTrial({ id: "x2", sessionId: "s2", split: "calibration", label: true }),
          makeTrial({ id: "x3", sessionId: "s3", split: "calibration", label: true }),
          makeTrial({ id: "x4", sessionId: "s4", split: "calibration", label: false }),
        ],
        3,
        "sessionId",
      ),
    ).toThrow(/has .* positives and 0 negatives/);

    for (const badK of [0, -1, 1.5, Number.NaN]) {
      expect(() => buildStratifiedFolds(grouped, badK, "sessionId")).toThrow(/Invalid kFolds/);
    }

    const exactGroupFolds = buildStratifiedFolds(
      [
        makeTrial({ id: "e1", screenId: "scr1", split: "calibration", label: true }),
        makeTrial({ id: "e2", screenId: "scr1", split: "calibration", label: false }),
        makeTrial({ id: "e3", screenId: "scr2", split: "calibration", label: true }),
        makeTrial({ id: "e4", screenId: "scr2", split: "calibration", label: false }),
      ],
      2,
      "screenId",
    );
    expect(exactGroupFolds.map((f) => f.length)).toEqual([2, 2]);

    const skewedTrials: LabelledTrial[] = [
      ...Array.from({ length: 6 }, (_, i) =>
        makeTrial({ id: `bp-${i}`, sessionId: "big-pos", split: "calibration", label: true }),
      ),
      makeTrial({ id: "sp-1", sessionId: "small-pos-1", split: "calibration", label: true }),
      makeTrial({ id: "sp-2", sessionId: "small-pos-2", split: "calibration", label: true }),
      ...Array.from({ length: 6 }, (_, i) =>
        makeTrial({ id: `bn-${i}`, sessionId: "big-neg", split: "calibration", label: false }),
      ),
      makeTrial({ id: "sn-1", sessionId: "small-neg-1", split: "calibration", label: false }),
      makeTrial({ id: "sn-2", sessionId: "small-neg-2", split: "calibration", label: false }),
    ];
    const balancedFolds = buildStratifiedFolds(skewedTrials, 3, "sessionId");
    const sizes = balancedFolds.map((f) => f.length).sort((a, b) => a - b);
    expect(sizes).toEqual([2, 7, 7]);
  });

  it("ranks 1e308 costs without Infinity ties and picks joint (threshold, minMargin) pairs instead of decoupled medians", () => {
    const hugeCostConfig = makeConfig({
      dataset: { ...makeConfig().dataset, kFolds: 3 },
      preRegisteredBars: {
        ...BASE_BARS,
        minPrecision: 0.5,
        minRecall: 0.5,
        falsePositiveCost: 1e308,
        falseNegativeCost: 1e308,
      },
    });
    // At 0.5: 4 FN (4e308 -> Infinity); at 0.2: 2 FP (2e308 -> Infinity); scaled cost picks 0.2 cleanly.
    const fourVsTwo = runStratifiedKFold(
      hugeCostConfig,
      [
        makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.4 }),
        makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.4 }),
        makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.4 }),
        makeTrial({ id: "p4", split: "calibration", label: true, probability: 0.4 }),
        makeTrial({ id: "p5", split: "calibration", label: true, probability: 0.4 }),
        makeTrial({ id: "p6", split: "calibration", label: true, probability: 0.4 }),
        makeTrial({ id: "p7", split: "calibration", label: true, probability: 0.9 }),
        makeTrial({ id: "p8", split: "calibration", label: true, probability: 0.9 }),
        makeTrial({ id: "p9", split: "calibration", label: true, probability: 0.9 }),
        makeTrial({ id: "p10", split: "calibration", label: true, probability: 0.9 }),
        makeTrial({ id: "p11", split: "calibration", label: true, probability: 0.9 }),
        makeTrial({ id: "p12", split: "calibration", label: true, probability: 0.9 }),
        makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.25 }),
        makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.25 }),
        makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.25 }),
        makeTrial({ id: "n4", split: "calibration", label: false, probability: 0.1 }),
        makeTrial({ id: "n5", split: "calibration", label: false, probability: 0.1 }),
        makeTrial({ id: "n6", split: "calibration", label: false, probability: 0.1 }),
        makeTrial({ id: "n7", split: "calibration", label: false, probability: 0.1 }),
        makeTrial({ id: "n8", split: "calibration", label: false, probability: 0.1 }),
        makeTrial({ id: "n9", split: "calibration", label: false, probability: 0.1 }),
      ],
      [0.2, 0.5],
    );
    expect(fourVsTwo.selectedThreshold).toBe(0.2);

    // 2D L1 fallback test: neither fold pair passes full calibration; avoid emitting decoupled median (0.45, 0.2).
    const jointConfig = makeConfig({
      gate: "grounding",
      dataset: { ...makeConfig().dataset, kFolds: 3 },
      preRegisteredBars: { ...BASE_BARS, minPrecision: 1, minRecall: 1 },
    });
    const jointTrials: LabelledTrial[] = [
      makeTrial({ id: "p0", split: "calibration", label: true, probability: 0.4, margin: 0.4 }),
      makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.9, margin: 0.9 }),
      makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.9, margin: 0.9 }),
      makeTrial({ id: "n0", split: "calibration", label: false, probability: 0.1, margin: 0.1 }),
      makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.1, margin: 0.1 }),
      makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.45, margin: 0.45 }),
    ];
    const jointFallback = runStratifiedKFold(jointConfig, jointTrials, [0.4, 0.5], [0.2, 0.4]);
    expect(jointFallback.feasibleFoldCount).toBe(2);
    expect(jointFallback.selectedThreshold).toBe(0.5);
    expect(jointFallback.selectedMinMargin).toBe(0.2);

    // 2D full-calibration optimum test when multiple fold pairs are feasible on full calibration.
    const jointFullOpt = runStratifiedKFold(
      makeConfig({
        gate: "grounding",
        dataset: { ...makeConfig().dataset, kFolds: 3 },
        preRegisteredBars: {
          ...BASE_BARS,
          minPrecision: 0.5,
          minRecall: 0.5,
          falsePositiveCost: 1,
          falseNegativeCost: 5,
        },
      }),
      [
        makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.9, margin: 0.9 }),
        makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.9, margin: 0.9 }),
        makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.3, margin: 0.9 }),
        makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.1, margin: 0.1 }),
        makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.1, margin: 0.1 }),
        makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.1, margin: 0.1 }),
      ],
      [0.2, 0.5],
      [0, 0.3],
    );
    expect(jointFullOpt.selectedThreshold).toBe(0.2);
    expect(jointFullOpt.selectedMinMargin).toBe(0);
  });

  it("ranks strictly cheaper threshold over one closer to 0.50, averages even medians, and rejects empty candidates", () => {
    const config = makeConfig({
      dataset: { ...makeConfig().dataset, kFolds: 3 },
      preRegisteredBars: { ...BASE_BARS, minPrecision: 0.5, minRecall: 0.5, falsePositiveCost: 1, falseNegativeCost: 5 },
    });
    const calibration: LabelledTrial[] = [
      makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.4 }),
      makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.4 }),
      makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.4 }),
      makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.1 }),
    ];
    const cheaperWins = runStratifiedKFold(config, calibration, [0.2, 0.5]);
    expect(cheaperWins.selectedThreshold).toBe(0.2);

    const evenConfig = makeConfig({
      dataset: { ...makeConfig().dataset, kFolds: 4 },
      preRegisteredBars: { ...BASE_BARS, minPrecision: 0.9, minRecall: 0.9 },
    });
    const evenCal: LabelledTrial[] = [
      makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.3 }),
      makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.7 }),
      makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.7 }),
      makeTrial({ id: "p4", split: "calibration", label: true, probability: 0.7 }),
      makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n4", split: "calibration", label: false, probability: 0.1 }),
    ];
    // Fold 0 omits p1 (0.3), leaving train positives all at 0.7 -> picks 0.5 (closer to 0.50); folds 1,2,3 have p1 (0.3) -> pick 0.2.
    const evenMedian = runStratifiedKFold(evenConfig, evenCal, [0.2, 0.5]);
    expect(evenMedian.selectedThreshold).toBeCloseTo(0.2, 6);

    const twoFoldEven = runStratifiedKFold(
      makeConfig({ dataset: { ...makeConfig().dataset, kFolds: 3 }, preRegisteredBars: { ...BASE_BARS, minPrecision: 1, minRecall: 1 } }),
      [
        makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.9 }),
        makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.4 }),
        makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.2 }),
        makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.1 }),
        makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.1 }),
        makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.3 }),
      ],
      [0.15, 0.35, 0.6],
    );
    // Fold 0 omits p1(0.9),n1(0.1): train pos={0.4,0.2}, neg={0.1,0.3} -> infeasible.
    // Fold 1 omits p2(0.4),n2(0.1): train pos={0.9,0.2}, neg={0.1,0.3} -> infeasible.
    // Fold 2 omits p3(0.2),n3(0.3): train pos={0.9,0.4}, neg={0.1,0.1} -> feasible at 0.35.
    expect(twoFoldEven.selectedThreshold).toBe(0.35);

    expect(() => runStratifiedKFold(config, calibration, [])).toThrow(/At least one candidate threshold/);
  });

  it("tunes (threshold, minMargin) pairs for grounding trials and propagates selectedMinMargin", () => {
    const config = makeConfig({
      gate: "grounding",
      dataset: { ...makeConfig().dataset, kFolds: 3 },
      preRegisteredBars: { ...BASE_BARS, minPrecision: 1, minRecall: 1 },
    });
    const calibration: LabelledTrial[] = [
      makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.8, margin: 0.5 }),
      makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.8, margin: 0.5 }),
      makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.8, margin: 0.5 }),
      makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.8, margin: 0.1 }),
      makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.8, margin: 0.1 }),
      makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.8, margin: 0.1 }),
    ];
    const report = runStratifiedKFold(config, calibration, [0.5], [0, 0.3, 0.4]);
    expect(report.feasibleFoldCount).toBe(3);
    expect(report.selectedThreshold).toBe(0.5);
    expect(report.candidateMarginThresholds).toEqual([0, 0.3, 0.4]);
    expect(report.selectedMinMargin).toBe(0.3);
    expect(report.folds.every((fold) => fold.selectedMinMargin === 0.3)).toBe(true);
  });

  it("returns null selectedThreshold when every fold is infeasible and ties toward 0.50 then lower threshold", () => {
    const infeasibleConfig = makeConfig({
      dataset: { ...makeConfig().dataset, kFolds: 3 },
      preRegisteredBars: { ...BASE_BARS, minPrecision: 1, minRecall: 1 },
    });
    const infeasibleCal = [
      makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.1 }),
      makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.1 }),
      makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.1 }),
      makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.9 }),
      makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.9 }),
      makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.9 }),
    ];
    const infeasible = runStratifiedKFold(infeasibleConfig, infeasibleCal);
    expect(infeasible.feasibleFoldCount).toBe(0);
    expect(infeasible.infeasibleFoldCount).toBe(3);
    expect(infeasible.selectedThreshold).toBeNull();

    const tieConfig = makeConfig({
      dataset: { ...makeConfig().dataset, kFolds: 3 },
      preRegisteredBars: { ...BASE_BARS, minPrecision: 0.5, minRecall: 0.5 },
    });
    const tieCal = [
      makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.9 }),
      makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.9 }),
      makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.9 }),
      makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.1 }),
    ];
    expect(runStratifiedKFold(tieConfig, tieCal, [0.3, 0.7, 0.4, 0.6]).selectedThreshold).toBe(0.4);
  });

  it("produces an averaged median when the feasible fold count is even", () => {
    const config = makeConfig({
      dataset: { ...makeConfig().dataset, kFolds: 4 },
      preRegisteredBars: { ...BASE_BARS, minPrecision: 1, minRecall: 1 },
    });
    const calibration = [
      makeTrial({ id: "p1", split: "calibration", label: true, probability: 0.35 }),
      makeTrial({ id: "p2", split: "calibration", label: true, probability: 0.8 }),
      makeTrial({ id: "p3", split: "calibration", label: true, probability: 0.8 }),
      makeTrial({ id: "p4", split: "calibration", label: true, probability: 0.8 }),
      makeTrial({ id: "n1", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n2", split: "calibration", label: false, probability: 0.45 }),
      makeTrial({ id: "n3", split: "calibration", label: false, probability: 0.1 }),
      makeTrial({ id: "n4", split: "calibration", label: false, probability: 0.1 }),
    ];
    // Fold 0 omits p1(0.35), n1(0.1) -> picks 0.5; Fold 1 omits p2(0.8), n2(0.45) -> picks 0.3.
    // Folds 2 & 3 contain both p1(0.35) and n2(0.45) -> infeasible.
    const report = runStratifiedKFold(config, calibration, [0.3, 0.5]);
    expect(report.feasibleFoldCount).toBe(2);
    expect(report.infeasibleFoldCount).toBe(2);
    expect(report.selectedThreshold).toBeCloseTo(0.4, 6);
  });
});

describe("holdout one-shot, config hash, frozen verification, & MDE gate", () => {
  it("adopts tuned threshold with matching frozenConfigPath, refuses second run, and changes configHash on candidate/agreement changes", () => {
    withTempDir((dir) => {
      const markerPath = join(dir, "holdout.marker.json");
      const frozenPath = join(dir, "frozen.json");
      const config = makeConfig();
      const dataset = buildWellBehavedDataset(config);
      const splits = validateSplits(config, dataset);
      writeMatchingFrozen(frozenPath, config, splits.datasetHash, splits.manifestHash);

      const report = runCalibration({
        config,
        dataset,
        markerPath,
        frozenConfigPath: frozenPath,
        recordedAt: "2026-12-29T00:00:00.000Z",
      });
      expect(report.status).toBe("passed");
      expect(report.holdout?.adopted).toBe("tuned");
      expect(report.holdout?.adoptedThreshold).not.toBe(0.5);
      expect(existsSync(markerPath)).toBe(true);
      expect(() => runCalibration({ config, dataset, markerPath })).toThrow(/already confirmed/);

      const otherCandidates = runCalibration({
        config,
        dataset,
        markerPath: join(dir, "holdout-2.marker.json"),
        candidateThresholds: [0.25, 0.5, 0.75],
      });
      expect(otherCandidates.configHash).not.toBe(report.configHash);

      const otherAgreementThreshold = runCalibration({
        config,
        dataset,
        markerPath: join(dir, "holdout-3.marker.json"),
        agreementThreshold: 0.45,
      });
      expect(otherAgreementThreshold.configHash).not.toBe(report.configHash);
    });
  });

  it("handles exact MDE boundary, below MDE, failing adopted minimums, overflow-safe costs, and empty heldOut", () => {
    withTempDir((dir) => {
      const config = makeConfig({ preRegisteredBars: { ...BASE_BARS, mde: 0.2 } });
      const heldOut = [
        makeTrial({ id: "h1", split: "held_out", label: true, probability: 0.8 }),
        makeTrial({ id: "h2", split: "held_out", label: true, probability: 0.45 }),
        makeTrial({ id: "h3", split: "held_out", label: false, probability: 0.2 }),
        makeTrial({ id: "h4", split: "held_out", label: false, probability: 0.1 }),
        makeTrial({ id: "h5", split: "held_out", label: false, probability: 0.1 }),
      ];

      const exactMde = evaluateHoldoutOnce(config, heldOut, 0.4, {
        configHash: "h",
        markerPath: join(dir, "m1.json"),
      });
      expect(exactMde.improvement).toBeCloseTo(0.2, 6);
      expect(exactMde.adopted).toBe("tuned");

      const strictMde = makeConfig({ preRegisteredBars: { ...BASE_BARS, mde: 0.25 } });
      const belowMde = evaluateHoldoutOnce(strictMde, heldOut, 0.4, {
        configHash: "h",
        markerPath: join(dir, "m2.json"),
      });
      expect(belowMde.adopted).toBe("default_0.50");

      const noCandidate = evaluateHoldoutOnce(strictMde, heldOut, null, {
        configHash: "h",
        markerPath: join(dir, "m3.json"),
      });
      expect(noCandidate.improvement).toBe(0);
      expect(noCandidate.adopted).toBe("default_0.50");

      const strictPR = makeConfig({ preRegisteredBars: { ...BASE_BARS, minPrecision: 0.99, minRecall: 0.99, mde: 0.1 } });
      const failMin = evaluateHoldoutOnce(
        strictPR,
        [...heldOut, makeTrial({ id: "h6", split: "held_out", label: false, probability: 0.42 })],
        0.4,
        { configHash: "h", markerPath: join(dir, "m4.json") },
      );
      expect(failMin.adopted).toBe("default_0.50");
      expect(failMin.meetsMinimums).toBe(false);

      const hugeCost = makeConfig({
        preRegisteredBars: { ...BASE_BARS, falsePositiveCost: 1e308, falseNegativeCost: 1e308, mde: 0.1 },
      });
      const overflowSafe = evaluateHoldoutOnce(hugeCost, heldOut, 0.4, {
        configHash: "h",
        markerPath: join(dir, "m5.json"),
      });
      expect(Number.isFinite(overflowSafe.improvement)).toBe(true);
      expect(overflowSafe.improvement).toBeCloseTo(0.2, 6);

      const emptyHoldout = evaluateHoldoutOnce(config, [], 0.4, {
        configHash: "h",
        markerPath: join(dir, "m6.json"),
      });
      expect(emptyHoldout.improvement).toBe(0);

      const allPosUnderflowConfig = makeConfig({
        preRegisteredBars: {
          ...BASE_BARS,
          minPrecision: 0.9,
          minRecall: 0.9,
          falsePositiveCost: 1e200,
          falseNegativeCost: 1e-200,
          mde: 0.5,
        },
      });
      const allPosHeldOut = Array.from({ length: 5 }, (_, i) =>
        makeTrial({ id: `ap-${i}`, split: "held_out", label: true, probability: 0.4 }),
      );
      const allPosImprovement = evaluateHoldoutOnce(allPosUnderflowConfig, allPosHeldOut, 0.35, {
        configHash: "h",
        markerPath: join(dir, "m-all-pos.json"),
      });
      expect(allPosImprovement.improvement).toBe(1);
      expect(allPosImprovement.adopted).toBe("tuned");

      const allNegUnderflowConfig = makeConfig({
        preRegisteredBars: {
          ...BASE_BARS,
          falsePositiveCost: 1e-200,
          falseNegativeCost: 1e200,
          mde: 0.5,
        },
      });
      const allNegHeldOut = Array.from({ length: 5 }, (_, i) =>
        makeTrial({ id: `an-${i}`, split: "held_out", label: false, probability: 0.6 }),
      );
      const allNegImprovement = evaluateHoldoutOnce(allNegUnderflowConfig, allNegHeldOut, 0.7, {
        configHash: "h",
        markerPath: join(dir, "m-all-neg.json"),
      });
      expect(allNegImprovement.improvement).toBe(1);
      expect(allNegImprovement.adopted).toBe("default_0.50");

      const failConfig = makeConfig({ preRegisteredBars: { ...BASE_BARS, minPrecision: 1, minRecall: 1 } });
      const failDataset = buildWellBehavedDataset(failConfig);
      const degradedRun = runCalibration({
        config: failConfig,
        dataset: {
          ...failDataset,
          trials: failDataset.trials.map((t) => (t.id === "hold-00" ? { ...t, probability: 0.01 } : t)),
        },
        markerPath: join(dir, "m7.json"),
      });
      expect(degradedRun.status).toBe("failed");
    });
  });

  it("rejects frozen config drift on every field and runs before Stage B without burning markerPath", () => {
    withTempDir((dir) => {
      const markerPath = join(dir, "holdout.marker.json");
      const config = makeConfig();
      const dataset = buildWellBehavedDataset(config);
      const splits = validateSplits(config, dataset);
      const cases: readonly {
        name: string;
        overrides: Parameters<typeof writeMatchingFrozen>[4];
      }[] = [
        { name: "rubric", overrides: { rubricVersion: "rubric-OLD" } },
        { name: "extraction", overrides: { extractionVersion: "extract-OLD" } },
        { name: "matrix", overrides: { scoreMatrixVersion: "matrix-OLD" } },
        { name: "datasetHash", overrides: { datasetHash: "wrong-dataset-hash" } },
        { name: "splitManifestHash", overrides: { splitManifestHash: "wrong-manifest-hash" } },
        { name: "graderModel", overrides: { models: { grader: "other/model" } } },
        { name: "typoGraderKey", overrides: { models: { grdaer: config.frozenVersions.graderModel } } },
        { name: "multiModelsNoGrader", overrides: { models: { a: "m1", b: "m2" } } },
      ];

      for (const testCase of cases) {
        const frozenPath = join(dir, `frozen-${testCase.name}.json`);
        writeMatchingFrozen(frozenPath, config, splits.datasetHash, splits.manifestHash, testCase.overrides);
        expect(() =>
          evaluateHoldoutOnce(config, splits.heldOut, 0.4, {
            configHash: "abc",
            frozenConfigPath: frozenPath,
            datasetHash: splits.datasetHash,
            splitManifestHash: splits.manifestHash,
            markerPath,
          }),
        ).toThrow(/Frozen config mismatch/);
      }

      const validFrozenPath = join(dir, "frozen-valid.json");
      writeMatchingFrozen(validFrozenPath, config, splits.datasetHash, splits.manifestHash);
      expect(() =>
        evaluateHoldoutOnce(config, splits.heldOut, 0.4, {
          configHash: "abc",
          expectedConfigHash: "abc",
          frozenConfigPath: validFrozenPath,
          splitManifestHash: splits.manifestHash,
          markerPath,
        }),
      ).toThrow(/datasetHash.*missing/);
      expect(() =>
        evaluateHoldoutOnce(config, splits.heldOut, 0.4, {
          configHash: "abc",
          expectedConfigHash: "abc",
          frozenConfigPath: validFrozenPath,
          datasetHash: splits.datasetHash,
          markerPath,
        }),
      ).toThrow(/splitManifestHash.*missing/);

      const preStageBFrozen = join(dir, "frozen-pre-b.json");
      writeMatchingFrozen(preStageBFrozen, config, splits.datasetHash, splits.manifestHash, {
        extractionVersion: "extract-OLD",
      });
      const failingAgreement: ScoredDataset = {
        ...dataset,
        trials: dataset.trials.map((t) => (t.split === "rubric_dev" && t.label ? { ...t, probability: 0.1 } : t)),
      };
      expect(() =>
        runCalibration({
          config: makeConfig({ preRegisteredBars: { ...BASE_BARS, maxFalseNegativeDivergence: 0.1 } }),
          dataset: failingAgreement,
          markerPath,
          frozenConfigPath: preStageBFrozen,
        }),
      ).toThrow(/Frozen config mismatch/);
      expect(existsSync(markerPath)).toBe(false);

      expect(() =>
        evaluateHoldoutOnce(config, splits.heldOut, 0.4, {
          configHash: "abc",
          expectedConfigHash: "def",
          markerPath,
        }),
      ).toThrow(/hash mismatch/);
      expect(existsSync(markerPath)).toBe(false);
    });
  });

  it("supports grounding margin tuning end-to-end in runCalibration", () => {
    withTempDir((dir) => {
      const markerPath = join(dir, "grounding.marker.json");
      const config = makeConfig({
        gate: "grounding",
        preRegisteredBars: { ...BASE_BARS, minPrecision: 0.9, minRecall: 0.9, mde: 0.1 },
      });
      const base = buildWellBehavedDataset(config);
      const trials = base.trials.map((trial) => {
        if (trial.split === "rubric_dev") return { ...trial, probability: trial.label ? 0.9 : 0.1, margin: 0.6 };
        return {
          ...trial,
          probability: trial.label ? 0.85 : 0.85,
          margin: trial.label ? 0.5 : 0.1,
        };
      });
      const report = runCalibration({
        config,
        dataset: { ...base, trials },
        candidateThresholds: [0.5],
        candidateMarginThresholds: [0, 0.3],
        markerPath,
      });
      expect(report.status).toBe("passed");
      expect(report.kfold?.selectedMinMargin).toBe(0.3);
      expect(report.holdout?.adopted).toBe("tuned");
      expect(report.holdout?.adoptedMinMargin).toBe(0.3);

      const defaultMarginReport = runCalibration({
        config,
        dataset: { ...base, trials },
        candidateThresholds: [0.5],
        markerPath: join(dir, "grounding-default-margin.marker.json"),
      });
      expect(defaultMarginReport.kfold?.candidateMarginThresholds).toEqual([0]);
      expect(defaultMarginReport.kfold?.selectedMinMargin).toBeNull();
      expect(defaultMarginReport.configHash).not.toBe(report.configHash);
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

  it("converges cleanly with Newton-Raphson on extreme 0.0 / 1.0 probabilities and gates adoption by MDE", () => {
    const adoptConfig = makeConfig({
      preRegisteredBars: { ...BASE_BARS, readScoresAsConfidence: true, mde: 0.05 },
    });
    const calibration: LabelledTrial[] = [];
    const heldOut: LabelledTrial[] = [];
    for (let i = 0; i < 24; i++) {
      const label = i < 12;
      calibration.push(makeTrial({ id: `pc-${i}`, split: "calibration", label, probability: label ? 0.0 : 1.0 }));
      heldOut.push(makeTrial({ id: `ph-${i}`, split: "held_out", label, probability: label ? 0.0 : 1.0 }));
    }
    const first = runProbabilityCalibration(adoptConfig, calibration, heldOut);
    const second = runProbabilityCalibration(adoptConfig, calibration, heldOut);
    expect(first).toEqual(second);
    expect(first.applied).toBe(true);
    if (!first.applied) throw new Error("expected applied report");
    expect(Number.isFinite(first.slope)).toBe(true);
    expect(Number.isFinite(first.intercept)).toBe(true);
    expect(first.rawHoldoutBrier).toBeCloseTo(1, 6);
    expect(first.calibratedHoldoutBrier).toBeLessThan(0.05);
    expect(first.adopted).toBe(true);

    const wellCalibrated: LabelledTrial[] = [];
    for (let i = 0; i < 24; i++) {
      const label = i < 12;
      wellCalibrated.push(
        makeTrial({ id: `wc-${i}`, split: "calibration", label, probability: label ? 0.95 : 0.05 }),
      );
    }
    const wellCalibratedHoldout: LabelledTrial[] = wellCalibrated.map((t, i) => ({
      ...t,
      id: `wh-${i}`,
      split: "held_out" as const,
    }));
    const notAdopted = runProbabilityCalibration(adoptConfig, wellCalibrated, wellCalibratedHoldout);
    expect(notAdopted.applied).toBe(true);
    expect(notAdopted.adopted).toBe(false);
    expect(() =>
      runProbabilityCalibration(
        adoptConfig,
        [{ ...calibration[0]!, probability: Number.NaN }, ...calibration.slice(1)],
        heldOut,
      ),
    ).toThrow(/Invalid probability/);
  });

  it("computes weighted multi-bin ECE and validates Brier/ECE inputs", () => {
    expect(computeBrierScore([], [])).toBe(0);
    expect(computeEce([], [])).toBe(0);

    const trials = [
      makeTrial({ id: "t1", split: "held_out", label: true, probability: 0.1 }),
      makeTrial({ id: "t2", split: "held_out", label: false, probability: 0.1 }),
      makeTrial({ id: "t3", split: "held_out", label: true, probability: 0.9 }),
      makeTrial({ id: "t4", split: "held_out", label: true, probability: 1.0 }),
    ];
    // Bin 0 (0..0.5): probs [0.1, 0.1] avg 0.1, labels [1, 0] avg 0.5 -> |0.1 - 0.5| = 0.4 * (2/4) = 0.2
    // Bin 1 (0.5..1.0]: probs [0.9, 1.0] avg 0.95, labels [1, 1] avg 1.0 -> |0.95 - 1.0| = 0.05 * (2/4) = 0.025
    expect(computeEce(trials, [0.1, 0.1, 0.9, 1.0], 2)).toBeCloseTo(0.225, 6);
    expect(computeBrierScore(trials, [0.1, 0.1, 0.9, 1.0])).toBeCloseTo((0.81 + 0.01 + 0.01 + 0) / 4, 6);

    expect(() => computeBrierScore(trials, [0.1])).toThrow(/Length mismatch/);
    expect(() => computeBrierScore([trials[0]!], [-0.1])).toThrow(/Invalid probability/);
    expect(() => computeBrierScore([trials[0]!], [1.1])).toThrow(/Invalid probability/);
    expect(() => computeEce(trials, [0.1, 0.1, 0.9, 1.0], 0)).toThrow(/Invalid binCount/);
    expect(() => computeEce(trials, [0.1, 0.1, 0.9, 1.0], 1.5)).toThrow(/Invalid binCount/);
    expect(computeEce(trials, [0.1, 0.1, 0.9, 1.0])).toBeGreaterThan(0);

    const zeroVarConfig = makeConfig({
      preRegisteredBars: { ...BASE_BARS, readScoresAsConfidence: true, mde: 0.05 },
    });
    const zeroVarTrials = Array.from({ length: 12 }, (_, i) =>
      makeTrial({ id: `zv-${i}`, split: "calibration", label: i < 6, probability: 0.5 }),
    );
    const zeroVarHoldout = zeroVarTrials.map((t, i) => ({ ...t, id: `zvh-${i}`, split: "held_out" as const }));
    const zeroVarReport = runProbabilityCalibration(zeroVarConfig, zeroVarTrials, zeroVarHoldout);
    expect(zeroVarReport.applied).toBe(true);
    if (!zeroVarReport.applied) throw new Error("expected applied report");
    expect(Number.isFinite(zeroVarReport.slope)).toBe(true);
    expect(Number.isFinite(zeroVarReport.intercept)).toBe(true);
    expect(zeroVarReport.adopted).toBe(false);

    const clampBoundaryTrials = Array.from({ length: 12 }, (_, i) => {
      const label = i < 6;
      const prob = i === 0 ? 1e-6 : i === 6 ? 1 - 1e-6 : label ? 0.8 : 0.2;
      return makeTrial({ id: `cb-${i}`, split: "calibration", label, probability: prob });
    });
    const clampBoundaryHoldout = clampBoundaryTrials.map((t, i) => ({
      ...t,
      id: `cbh-${i}`,
      split: "held_out" as const,
    }));
    const clampReport = runProbabilityCalibration(zeroVarConfig, clampBoundaryTrials, clampBoundaryHoldout);
    expect(clampReport.applied).toBe(true);
    expect(() =>
      runProbabilityCalibration(
        zeroVarConfig,
        [{ ...clampBoundaryTrials[0]!, probability: Number.POSITIVE_INFINITY }, ...clampBoundaryTrials.slice(1)],
        clampBoundaryHoldout,
      ),
    ).toThrow(/Invalid probability/);
    expect(() =>
      runProbabilityCalibration(
        zeroVarConfig,
        clampBoundaryTrials.map((t) => ({ ...t, label: true })),
        clampBoundaryHoldout,
      ),
    ).toThrow(/has .* positives and 0 negatives/);
  });

  it("stratifies mixed groups alongside a large pure-positive group without starving negatives", () => {
    const t = (id: string, sessionId: string, label: boolean): LabelledTrial =>
      makeTrial({ id, sessionId, screenId: id, split: "calibration", label, probability: label ? 0.8 : 0.2 });
    const trials: LabelledTrial[] = [
      ...Array.from({ length: 10 }, (_, i) => t(`g1-${i}`, "G1", true)),
      ...Array.from({ length: 5 }, (_, i) => t(`g2-${i}`, "G2", true)),
      ...Array.from({ length: 5 }, (_, i) => t(`g3-${i}`, "G3", true)),
      t("g4-p", "G4", true),
      t("g4-n", "G4", false),
      t("g5-p", "G5", true),
      t("g5-n", "G5", false),
      t("g6-p", "G6", true),
      t("g6-n", "G6", false),
    ];
    const folds = buildStratifiedFolds(trials, 3, "sessionId");
    expect(folds).toHaveLength(3);
    for (const fold of folds) {
      expect(fold.some((trial) => trial.label)).toBe(true);
      expect(fold.some((trial) => !trial.label)).toBe(true);
    }
  });
});
