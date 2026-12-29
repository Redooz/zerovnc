import { assertValidThreshold, computeConfusion, DEFAULT_THRESHOLD } from "./metrics.ts";
import type { AgreementDisagreement, AgreementReport, CalibrationRunConfig, LabelledTrial } from "./types.ts";

function collectDisagreements(trials: readonly LabelledTrial[], threshold: number): AgreementDisagreement[] {
  const disagreements: AgreementDisagreement[] = [];
  for (const trial of trials) {
    const predicted = trial.probability >= threshold;
    if (predicted === trial.label) continue;
    disagreements.push({
      trialId: trial.id,
      sessionId: trial.sessionId,
      screenId: trial.screenId,
      label: trial.label,
      predicted,
      probability: trial.probability,
      direction: predicted ? "false_positive" : "false_negative",
      triageCategory: null,
    });
  }
  return disagreements;
}

function computeInterExpertCeiling(doubleLabelled: readonly LabelledTrial[]): number {
  if (doubleLabelled.length === 0) return 0;
  let agreements = 0;
  for (const trial of doubleLabelled) {
    if (trial.secondaryLabel === trial.label) agreements++;
  }
  return agreements / doubleLabelled.length;
}

export function evaluateAgreement(
  config: CalibrationRunConfig,
  rubricDev: readonly LabelledTrial[],
  doubleLabelled: readonly LabelledTrial[],
  threshold: number = DEFAULT_THRESHOLD,
): AgreementReport {
  assertValidThreshold(threshold);
  const bars = config.preRegisteredBars;
  const counts = computeConfusion(rubricDev, threshold, bars);
  const interExpertCeiling = computeInterExpertCeiling(doubleLabelled);
  const overallAgreement = rubricDev.length === 0 ? 0 : (counts.tp + counts.tn) / rubricDev.length;
  const overallGap = Math.max(0, interExpertCeiling - overallAgreement);
  const negatives = counts.fp + counts.tn;
  const positives = counts.tp + counts.fn;
  const falsePositiveRate = negatives === 0 ? null : counts.fp / negatives;
  const falseNegativeRate = positives === 0 ? null : counts.fn / positives;

  const reasons: string[] = [];
  if (overallGap > bars.maxOverallAgreementDivergence) {
    reasons.push(
      `overall agreement gap ${overallGap.toFixed(4)} exceeds max ${bars.maxOverallAgreementDivergence}`,
    );
  }
  if (falsePositiveRate === null) {
    reasons.push("false-positive divergence unmeasurable (no negative rubric_dev trials)");
  } else if (falsePositiveRate > bars.maxFalsePositiveDivergence) {
    reasons.push(
      `false-positive divergence ${falsePositiveRate.toFixed(4)} exceeds max ${bars.maxFalsePositiveDivergence}`,
    );
  }
  if (falseNegativeRate === null) {
    reasons.push("false-negative divergence unmeasurable (no positive rubric_dev trials)");
  } else if (falseNegativeRate > bars.maxFalseNegativeDivergence) {
    reasons.push(
      `false-negative divergence ${falseNegativeRate.toFixed(4)} exceeds max ${bars.maxFalseNegativeDivergence}`,
    );
  }

  return {
    threshold,
    rubricDevCount: rubricDev.length,
    doubleLabelledCount: doubleLabelled.length,
    interExpertCeiling,
    overallAgreement,
    overallGap,
    falsePositiveRate,
    falseNegativeRate,
    passed: reasons.length === 0,
    reasons,
    disagreements: collectDisagreements(rubricDev, threshold),
  };
}
