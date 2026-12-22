import { describe, expect, test } from "bun:test";
import type { RfbConnection } from "../../../src/adapters/outbound/vnc/rfb-connection.ts";
import { VncDesktopSession } from "../../../src/adapters/outbound/vnc/vnc-desktop-session.ts";
import { DesktopError } from "../../../src/domain/desktop/errors.ts";

function stubConnection(options: {
  refresh?: () => Promise<void>;
  pointer?: (buttons: number, x: number, y: number) => void;
  key?: (down: boolean, keysym: number) => void;
} = {}): { connection: RfbConnection; sent: string[]; closedCount: () => number } {
  const sent: string[] = [];
  let closes = 0;
  const connection = {
    framebuffer: {
      width: 4,
      height: 3,
      snapshot: () => new Uint8Array(4 * 3 * 4).fill(42),
    },
    pointer: (buttons: number, x: number, y: number) => {
      options.pointer?.(buttons, x, y);
      sent.push(`pointer ${buttons} ${x} ${y}`);
    },
    key: (down: boolean, keysym: number) => {
      options.key?.(down, keysym);
      sent.push(`key ${down} ${keysym}`);
    },
    refresh: async () => {
      await options.refresh?.();
    },
    close: () => {
      closes += 1;
    },
    frameRevision: 7,
  };
  return { connection: connection as unknown as RfbConnection, sent, closedCount: () => closes };
}

describe("VNC desktop session input", () => {
  test("sends input whose signal is still live", async () => {
    const { connection, sent } = stubConnection();
    const session = new VncDesktopSession(connection, { now: () => new Date() });
    await session.pointer({ buttons: 1, x: 2, y: 1, signal: new AbortController().signal });
    await session.key({ down: true, keysym: 0xff0d, signal: new AbortController().signal });
    expect(sent).toEqual(["pointer 1 2 1", "key true 65293"]);
  });

  test("drops input whose signal has aborted, without closing the session", async () => {
    const { connection, sent, closedCount } = stubConnection();
    const session = new VncDesktopSession(connection, { now: () => new Date() });
    const controller = new AbortController();
    controller.abort(new DesktopError("timeout", "deadline"));
    let error: unknown = null;
    try {
      await session.pointer({ buttons: 1, x: 0, y: 0, signal: controller.signal });
    } catch (caught) {
      error = caught;
    }
    expect((error as DesktopError).kind).toBe("timeout");
    expect(sent).toEqual([]);
    expect(closedCount()).toBe(0);
    await session.key({ down: true, keysym: 97, signal: new AbortController().signal });
    expect(sent).toEqual(["key true 97"]);
  });

  test("capture returns a screenshot with screen dimensions, timestamp, and revision", async () => {
    const { connection } = stubConnection();
    const capturedAt = new Date("2026-10-10T12:00:00.000Z");
    const session = new VncDesktopSession(connection, { now: () => capturedAt });
    expect(session.screen).toEqual({ width: 4, height: 3 });
    const shot = await session.capture({ observationId: "obs-9", signal: new AbortController().signal });
    expect(shot.observationId).toBe("obs-9");
    expect(shot.capturedAt).toEqual(capturedAt);
    expect(shot.frameRevision).toBe(7);
    expect(shot.width).toBe(4);
    expect(shot.height).toBe(3);
  });

  test("refresh error closes the session and blocks subsequent calls", async () => {
    const { connection, closedCount } = stubConnection({
      refresh: async () => {
        throw new DesktopError("incomplete_frame", "short read");
      },
    });
    const session = new VncDesktopSession(connection, { now: () => new Date() });
    await expect(session.capture({ observationId: "o1", signal: new AbortController().signal })).rejects.toThrow("short read");
    expect(closedCount()).toBe(1);
    await expect(session.capture({ observationId: "o2", signal: new AbortController().signal })).rejects.toThrow("closed");
    await expect(session.key({ down: true, keysym: 97, signal: new AbortController().signal })).rejects.toThrow("closed");
  });

  test("send error closes the session and close is idempotent", async () => {
    const { connection, closedCount } = stubConnection({
      pointer: () => {
        throw new DesktopError("protocol_error", "bad pointer");
      },
    });
    const session = new VncDesktopSession(connection, { now: () => new Date() });
    await expect(session.pointer({ buttons: 1, x: 0, y: 0, signal: new AbortController().signal })).rejects.toThrow("bad pointer");
    expect(closedCount()).toBe(1);
    await session.close();
    await session.close();
    expect(closedCount()).toBe(1);
  });

  test("serializes capture and input strictly in submission order", async () => {
    const order: string[] = [];
    let releaseRefresh!: () => void;
    const { connection } = stubConnection({
      refresh: async () => {
        order.push("refresh:start");
        await new Promise<void>((resolve) => {
          releaseRefresh = resolve;
        });
        order.push("refresh:end");
      },
      key: () => {
        order.push("key");
      },
    });
    const session = new VncDesktopSession(connection, { now: () => new Date() });
    const capturing = session.capture({ observationId: "o1", signal: new AbortController().signal });
    const typing = session.key({ down: true, keysym: 97, signal: new AbortController().signal });
    await Bun.sleep(10);
    expect(order).toEqual(["refresh:start"]);
    releaseRefresh();
    await Promise.all([capturing, typing]);
    expect(order).toEqual(["refresh:start", "refresh:end", "key"]);
  });
});
