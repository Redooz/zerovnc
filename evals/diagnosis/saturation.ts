import type { SaturationMilestone, SaturationPoint, SaturationReport } from "./types.ts";

export const DEFAULT_SATURATION_MILESTONES: readonly number[] = [30, 50, 100];
export const DEFAULT_SATURATION_TAIL_TARGET = 10;
const MINIMUM_SATURATION_TRACE_COUNT = 30;

export interface SaturationTraceInput {
  readonly traceId: string;
  readonly modeIds: ReadonlySet<string>;
}

export function buildSaturationReport(
  traces: readonly SaturationTraceInput[],
  milestoneTargets: readonly number[],
  tailTarget: number,
): SaturationReport {
  const seenModes = new Set<string>();
  const curve: SaturationPoint[] = [];
  let consecutiveZeroNew = 0;
  let codedTraceCount = 0;

  for (let i = 0; i < traces.length; i += 1) {
    const trace = traces[i] as SaturationTraceInput;
    const isCoded = trace.modeIds.size > 0;
    const newModes = [...trace.modeIds].filter((id) => !seenModes.has(id)).sort();
    for (const id of newModes) seenModes.add(id);
    if (isCoded) {
      codedTraceCount += 1;
      consecutiveZeroNew = newModes.length === 0 ? consecutiveZeroNew + 1 : 0;
    }
    curve.push({
      traceIndex: i + 1,
      traceId: trace.traceId,
      newModes,
      cumulativeModes: seenModes.size,
      consecutiveZeroNew,
    });
  }

  const uniqueTraceCount = traces.length;
  const milestones: SaturationMilestone[] = milestoneTargets.map((target) => ({
    target,
    reached: uniqueTraceCount >= target,
    remaining: Math.max(0, target - uniqueTraceCount),
  }));

  return {
    uniqueTraceCount,
    codedTraceCount,
    milestones,
    curve,
    consecutiveZeroNewAtEnd: consecutiveZeroNew,
    saturated: codedTraceCount >= MINIMUM_SATURATION_TRACE_COUNT && consecutiveZeroNew >= tailTarget,
  };
}
