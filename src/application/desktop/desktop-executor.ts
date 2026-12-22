import { abortError, DesktopError } from "../../domain/desktop/errors.ts";
import type { Screenshot } from "../../domain/desktop/screenshot.ts";
import type { Action } from "../../domain/execution/types.ts";
import type { Clock } from "../ports/clock.ts";
import type { DesktopSession } from "../ports/desktop-session.ts";
import type { IdGenerator } from "../ports/id-generator.ts";
import { HeldInputTracker } from "./held-inputs.ts";
import { keysymsForChord, keysymsForText } from "./keysyms.ts";
import { ARTIFACT_TIMEOUT_MS, recordCapturedObservation, type ExecutorTrace } from "./observation-recorder.ts";

export { RELEASE_BUDGET_MS } from "./held-inputs.ts";
export { ARTIFACT_TIMEOUT_MS, type ExecutorTrace } from "./observation-recorder.ts";

export const CLICK_HOLD_MS = 120;
export const REPAINT_WINDOW_MS = 1_000;
export const KEY_GAP_MS = 20;
const MAX_WAIT_MS = 10_000;
const MAX_SCROLL_STEPS = 20;

const BUTTON_LEFT = 1;
const WHEEL_UP = 8;
const WHEEL_DOWN = 16;

export interface ExecutorTiming {
  readonly clickHoldMs: number;
  readonly repaintMs: number;
  readonly keyGapMs: number;
  readonly artifactTimeoutMs?: number;
}

export type ActionStatus = "executed" | "rejected" | "interrupted" | "failed" | "discarded";

export interface ActionResult {
  readonly kind: Action["kind"];
  readonly status: ActionStatus;
  readonly reason?: string;
  readonly observationId?: string;
}

export interface ExecutorOptions {
  readonly session: DesktopSession;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly screen: { readonly width: number; readonly height: number };
  readonly signal: AbortSignal;
  readonly deadlineAt?: Date;
  readonly now?: () => number;
  readonly timing?: ExecutorTiming;
  readonly trace?: ExecutorTrace;
}

export class DesktopExecutor {
  private latest: Screenshot | null = null;
  private pointer: { x: number; y: number };
  private inputSinceCapture = false;
  private readonly held = new HeldInputTracker();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly timing: ExecutorTiming;

  constructor(private readonly options: ExecutorOptions) {
    this.pointer = { x: Math.floor(options.screen.width / 2), y: Math.floor(options.screen.height / 2) };
    this.timing = options.timing ?? { clickHoldMs: CLICK_HOLD_MS, repaintMs: REPAINT_WINDOW_MS, keyGapMs: KEY_GAP_MS };
  }

  get latestScreenshot(): Screenshot | null {
    return this.latest;
  }

  async observe(): Promise<Screenshot> {
    return this.exclusive(async () => {
      if (this.inputSinceCapture) await this.sleep(this.timing.repaintMs);
      return this.capture();
    });
  }

  async run(batch: readonly Action[]): Promise<ActionResult[]> {
    return this.exclusive(() => this.runBatch(batch));
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async runBatch(batch: readonly Action[]): Promise<ActionResult[]> {
    const results: ActionResult[] = [];
    let stopped = false;
    for (const action of batch) {
      if (stopped) {
        results.push({ kind: action.kind, status: "discarded" });
        this.emit("action", { action: action.kind, status: "discarded", reason: null, observation_id: null, duration_ms: 0 });
        continue;
      }
      const result = await this.runOne(action);
      results.push(result);
      if (result.status !== "executed") stopped = true;
    }
    await this.held.releaseAll({
      session: this.options.session,
      signal: this.options.signal,
      deadlineAt: this.options.deadlineAt,
      now: this.options.now,
    });
    return results;
  }

  private async runOne(action: Action): Promise<ActionResult> {
    const started = this.options.clock.now().getTime();
    const result = await this.perform(action);
    this.emit("action", {
      action: result.kind,
      status: result.status,
      reason: result.reason ?? null,
      observation_id: action.kind === "wait" ? null : action.observationId,
      duration_ms: this.options.clock.now().getTime() - started,
    });
    return result;
  }

  private async perform(action: Action): Promise<ActionResult> {
    const { signal } = this.options;
    if (signal.aborted) return { kind: action.kind, status: "interrupted", reason: abortError(signal).message };
    if (action.kind !== "wait" && action.kind !== "screenshot" && this.latest?.observationId !== action.observationId) {
      return { kind: action.kind, status: "rejected", reason: "action refers to a stale or unknown observation" };
    }
    try {
      switch (action.kind) {
        case "click":
          return await this.click(action.x, action.y);
        case "type":
          return await this.typeText(action.text);
        case "select_all_and_type":
          return await this.selectAllAndType(action.text);
        case "key":
          return await this.pressChord(action.key);
        case "scroll":
          return await this.scroll(action.delta);
        case "wait":
          return await this.wait(action.ms);
        case "screenshot":
          return await this.screenshot();
      }
    } catch (error) {
      return resultForError(action.kind, error);
    }
  }

  private async click(x: number, y: number): Promise<ActionResult> {
    if (!this.inScreen(x, y)) return { kind: "click", status: "rejected", reason: "click is outside the screen" };
    this.pointer = { x, y };
    await this.send(() => this.options.session.pointer({ signal: this.options.signal, buttons: BUTTON_LEFT, x, y }));
    this.held.recordButtonDown(x, y);
    this.inputSinceCapture = true;
    await this.sleep(this.timing.clickHoldMs);
    const at = this.pointer;
    await this.send(() => this.options.session.pointer({ signal: this.options.signal, buttons: 0, ...at }));
    this.held.removeButton();
    return { kind: "click", status: "executed" };
  }

  private async typeText(text: string): Promise<ActionResult> {
    await this.typeKeysyms(keysymsForText(text));
    return { kind: "type", status: "executed" };
  }

  private async selectAllAndType(text: string): Promise<ActionResult> {
    await this.pressChordKeys([0xffe3, 0x61]);
    await this.typeKeysyms(keysymsForText(text));
    return { kind: "select_all_and_type", status: "executed" };
  }

  private async pressChord(chord: string): Promise<ActionResult> {
    const keysyms = keysymsForChord(chord);
    if (keysyms === null) return { kind: "key", status: "rejected", reason: "unrecognized key" };
    await this.pressChordKeys(keysyms);
    return { kind: "key", status: "executed" };
  }

  private async scroll(delta: number): Promise<ActionResult> {
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > MAX_SCROLL_STEPS) {
      return { kind: "scroll", status: "rejected", reason: "scroll must be 1-20 steps" };
    }
    const mask = delta > 0 ? WHEEL_DOWN : WHEEL_UP;
    for (let step = 0; step < Math.abs(delta); step++) {
      await this.send(() => this.options.session.pointer({ signal: this.options.signal, buttons: mask, ...this.pointer }));
      await this.send(() => this.options.session.pointer({ signal: this.options.signal, buttons: 0, ...this.pointer }));
    }
    this.inputSinceCapture = true;
    return { kind: "scroll", status: "executed" };
  }

  private async wait(ms: number): Promise<ActionResult> {
    if (!Number.isInteger(ms) || ms < 0 || ms > MAX_WAIT_MS) {
      return { kind: "wait", status: "rejected", reason: "wait must be 0-10000 ms" };
    }
    await this.sleep(ms);
    return { kind: "wait", status: "executed" };
  }

  private async screenshot(): Promise<ActionResult> {
    if (this.inputSinceCapture) await this.sleep(this.timing.repaintMs);
    const shot = await this.capture();
    return { kind: "screenshot", status: "executed", observationId: shot.observationId };
  }

  private async capture(): Promise<Screenshot> {
    const observationId = this.options.ids.next();
    const shot = await this.options.session.capture({ observationId, signal: this.options.signal });
    this.latest = shot;
    this.inputSinceCapture = false;
    await recordCapturedObservation(this.options.trace, shot, this.timing.artifactTimeoutMs ?? ARTIFACT_TIMEOUT_MS);
    return shot;
  }

  private emit(kind: "action" | "observation" | "error", payload: Record<string, unknown>): void {
    const trace = this.options.trace;
    if (!trace) return;
    trace.recorder.record({ taskId: trace.taskId, kind, payload, parentSpanId: trace.parentSpanId ?? null });
  }

  private async pressChordKeys(keysyms: readonly number[]): Promise<void> {
    for (const keysym of keysyms) {
      await this.send(() => this.options.session.key({ signal: this.options.signal, down: true, keysym }));
      this.held.recordKeyDown(keysym);
    }
    this.inputSinceCapture = true;
    for (const keysym of [...keysyms].reverse()) {
      await this.send(() => this.options.session.key({ signal: this.options.signal, down: false, keysym }));
      this.held.removeKey(keysym);
      await this.sleep(this.timing.keyGapMs);
    }
  }

  private async typeKeysyms(keysyms: readonly number[]): Promise<void> {
    for (const keysym of keysyms) {
      await this.pressChordKeys([keysym]);
    }
  }

  private async send(operation: () => Promise<void>): Promise<void> {
    if (this.options.signal.aborted) throw abortError(this.options.signal);
    await operation();
  }

  private async sleep(ms: number): Promise<void> {
    if (ms <= 0) return;
    const { signal } = this.options;
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(abortError(signal));
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(abortError(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private inScreen(x: number, y: number): boolean {
    const { width, height } = this.options.screen;
    return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < width && y < height;
  }
}

function resultForError(kind: Action["kind"], error: unknown): ActionResult {
  if (error instanceof DesktopError && (error.kind === "timeout" || error.kind === "cancelled")) {
    return { kind, status: "interrupted", reason: error.message };
  }
  const reason = error instanceof DesktopError ? error.message : "unexpected executor error";
  return { kind, status: "failed", reason };
}
