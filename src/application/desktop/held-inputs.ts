import { DesktopError } from "../../domain/desktop/errors.ts";
import type { DesktopSession } from "../ports/desktop-session.ts";

export const RELEASE_BUDGET_MS = 1_000;

type HeldInput =
  | { readonly kind: "key"; readonly keysym: number }
  | { readonly kind: "button"; readonly x: number; readonly y: number };

export class HeldInputTracker {
  private readonly held: HeldInput[] = [];

  recordButtonDown(x: number, y: number): void {
    this.held.push({ kind: "button", x, y });
  }

  recordKeyDown(keysym: number): void {
    this.held.push({ kind: "key", keysym });
  }

  removeButton(): void {
    this.remove((held) => held.kind === "button");
  }

  removeKey(keysym: number): void {
    this.remove((held) => held.kind === "key" && held.keysym === keysym);
  }

  async releaseAll(params: {
    readonly session: DesktopSession;
    readonly signal: AbortSignal;
    readonly deadlineAt?: Date;
    readonly now?: () => number;
  }): Promise<void> {
    if (this.held.length === 0) return;
    const reason = params.signal.reason;
    const pastDeadline = reason instanceof DesktopError && reason.kind === "timeout";
    if (pastDeadline) {
      this.held.length = 0;
      return;
    }
    const now = params.now?.() ?? Date.now();
    const untilDeadline = params.deadlineAt ? params.deadlineAt.getTime() - now : Infinity;
    const budget = Math.min(RELEASE_BUDGET_MS, untilDeadline);
    if (budget <= 0) {
      this.held.length = 0;
      return;
    }
    const releaseSignal = AbortSignal.timeout(budget);
    for (const held of [...this.held].reverse()) {
      try {
        if (held.kind === "key") {
          await params.session.key({ signal: releaseSignal, down: false, keysym: held.keysym });
        } else {
          await params.session.pointer({ signal: releaseSignal, buttons: 0, x: held.x, y: held.y });
        }
      } catch {
        break;
      }
    }
    this.held.length = 0;
  }

  private remove(match: (held: HeldInput) => boolean): void {
    const index = this.held.findIndex(match);
    if (index >= 0) this.held.splice(index, 1);
  }
}
