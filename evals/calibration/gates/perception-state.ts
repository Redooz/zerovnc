import type { ObservedElement } from "../../../src/domain/perception/observation.ts";

export interface PerceptionDisabledLabel {
  readonly elementId: string;
  readonly disabled: boolean;
}

export interface PerceptionDisabledScreen {
  readonly screenId: string;
  readonly exhaustive: boolean;
  readonly elements: readonly ObservedElement[];
  readonly groundTruth: readonly PerceptionDisabledLabel[];
}

export interface DisabledFalseFlag {
  readonly screenId: string;
  readonly elementId: string;
  readonly reason: "predicted_disabled_on_enabled" | "unlabeled_disabled_on_exhaustive_screen";
}

export interface PerceptionDisabledScreenAudit {
  readonly screenId: string;
  readonly exhaustive: boolean;
  readonly tp: number;
  readonly fp: number;
  readonly tn: number;
  readonly fn: number;
  readonly missingElementIds: readonly string[];
  readonly falseFlags: readonly DisabledFalseFlag[];
}

export interface PerceptionDisabledAuditReport {
  readonly tp: number;
  readonly fp: number;
  readonly tn: number;
  readonly fn: number;
  readonly missingCount: number;
  readonly precision: number | null;
  readonly recall: number | null;
  readonly falseFlags: readonly DisabledFalseFlag[];
  readonly screens: readonly PerceptionDisabledScreenAudit[];
}

function auditSingleScreen(screen: PerceptionDisabledScreen): PerceptionDisabledScreenAudit {
  const predictedById = new Map<string, boolean>();
  for (const element of screen.elements) {
    predictedById.set(element.id, element.disabled === true);
  }
  const labelledIds = new Set<string>();
  const missingElementIds: string[] = [];
  const falseFlags: DisabledFalseFlag[] = [];
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;

  for (const truth of screen.groundTruth) {
    labelledIds.add(truth.elementId);
    const predicted = predictedById.get(truth.elementId);
    if (predicted === undefined) {
      missingElementIds.push(truth.elementId);
      if (truth.disabled) fn++;
      continue;
    }
    if (predicted && truth.disabled) tp++;
    else if (predicted) {
      fp++;
      falseFlags.push({
        screenId: screen.screenId,
        elementId: truth.elementId,
        reason: "predicted_disabled_on_enabled",
      });
    } else if (truth.disabled) fn++;
    else tn++;
  }

  if (screen.exhaustive) {
    for (const element of screen.elements) {
      if (!labelledIds.has(element.id) && element.disabled === true) {
        fp++;
        falseFlags.push({
          screenId: screen.screenId,
          elementId: element.id,
          reason: "unlabeled_disabled_on_exhaustive_screen",
        });
      }
    }
  }

  return { screenId: screen.screenId, exhaustive: screen.exhaustive, tp, fp, tn, fn, missingElementIds, falseFlags };
}

export function auditPerceptionDisabledState(
  screens: readonly PerceptionDisabledScreen[],
): PerceptionDisabledAuditReport {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let missingCount = 0;
  const falseFlags: DisabledFalseFlag[] = [];
  const screenAudits: PerceptionDisabledScreenAudit[] = [];

  for (const screen of screens) {
    const audit = auditSingleScreen(screen);
    tp += audit.tp;
    fp += audit.fp;
    tn += audit.tn;
    fn += audit.fn;
    missingCount += audit.missingElementIds.length;
    falseFlags.push(...audit.falseFlags);
    screenAudits.push(audit);
  }

  return {
    tp,
    fp,
    tn,
    fn,
    missingCount,
    precision: tp + fp === 0 ? null : tp / (tp + fp),
    recall: tp + fn === 0 ? null : tp / (tp + fn),
    falseFlags,
    screens: screenAudits,
  };
}
