import type { TraceEvent } from "../../domain/execution/types.ts";

export function formatTimeline(events: readonly TraceEvent[]): string[] {
  return events.map((event) => {
    const time = event.at.toISOString().slice(11, 23);
    const parent = event.parentSpanId ? ` <${event.parentSpanId}` : "";
    const payload = Object.keys(event.payload).length > 0 ? ` ${JSON.stringify(event.payload)}` : "";
    const missing = event.kind === "observation" && event.payload.artifact_ref === null ? "  <- screenshot missing" : "";
    return `${time}  ${event.kind.padEnd(18)} [${event.spanId}${parent}]${payload}${missing}`;
  });
}
