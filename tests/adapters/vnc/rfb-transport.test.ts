import { afterEach, describe, expect, test } from "bun:test";
import { RfbReader } from "../../../src/adapters/outbound/vnc/rfb-reader.ts";
import { openWebSocketTransport } from "../../../src/adapters/outbound/vnc/rfb-transport.ts";
import { DesktopError } from "../../../src/domain/desktop/errors.ts";

let server: ReturnType<typeof Bun.serve> | null = null;
let releasePendingFetch: (() => void) | null = null;
const timers = new Set<ReturnType<typeof setTimeout>>();

function schedule(fn: () => void, ms: number): void {
  const timer = setTimeout(() => {
    timers.delete(timer);
    fn();
  }, ms);
  timers.add(timer);
}

afterEach(() => {
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
  releasePendingFetch?.();
  releasePendingFetch = null;
  server?.stop(true);
  server = null;
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
    timers.add(timer);
    promise.then(
      (value) => {
        clearTimeout(timer);
        timers.delete(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        timers.delete(timer);
        reject(error);
      },
    );
  });
}

function startWsServer(handlers: {
  onOpen?: (ws: { send(data: string | Uint8Array): void; close(code?: number): void }) => void;
  onMessage?: (ws: { send(data: string | Uint8Array): void; close(code?: number): void }, msg: string | Buffer) => void;
}): string {
  server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req, { data: undefined })) return undefined;
      return new Response("upgrade required", { status: 400 });
    },
    websocket: {
      open(ws) {
        handlers.onOpen?.(ws);
      },
      message(ws, message) {
        handlers.onMessage?.(ws, message);
      },
    },
  });
  return `ws://127.0.0.1:${server.port}/websockify`;
}

describe("openWebSocketTransport", () => {
  test("delivers binary frames to the reader and sends binary messages back", async () => {
    const messageReceived = deferred<Uint8Array>();
    const url = startWsServer({
      onOpen(ws) {
        ws.send(Uint8Array.of(1, 2, 3, 4));
      },
      onMessage(_ws, msg) {
        if (typeof msg !== "string") messageReceived.resolve(new Uint8Array(msg));
      },
    });
    const reader = new RfbReader();
    const transport = await openWebSocketTransport(url, reader, new AbortController().signal);
    try {
      const bytes = await reader.take(4, AbortSignal.timeout(2_000));
      expect([...bytes]).toEqual([1, 2, 3, 4]);
      transport.send(Uint8Array.of(9, 8));
      const echoed = await withTimeout(messageReceived.promise, 2_000, "binary message");
      expect([...echoed]).toEqual([9, 8]);
    } finally {
      transport.close();
    }
  });

  test("rejects text frames by closing the reader with protocol error detail", async () => {
    const url = startWsServer({
      onOpen(ws) {
        ws.send("not-binary");
      },
    });
    const reader = new RfbReader();
    const transport = await openWebSocketTransport(url, reader, new AbortController().signal);
    try {
      await expect(reader.take(1, AbortSignal.timeout(2_000))).rejects.toThrow("unexpected text frame");
    } finally {
      transport.close();
    }
  });

  test("aborts immediately if signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new DesktopError("cancelled", "already stopped"));
    const reader = new RfbReader();
    await expect(openWebSocketTransport("ws://127.0.0.1:1/x", reader, controller.signal)).rejects.toThrow(
      "already stopped",
    );
  });

  test("reports connection_failed on an invalid WebSocket URL or refused port", async () => {
    const reader = new RfbReader();
    await expect(openWebSocketTransport("ws://", reader, new AbortController().signal)).rejects.toThrow(
      DesktopError,
    );
    const closed = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const closedPort = closed.port;
    closed.stop(true);
    await expect(
      openWebSocketTransport(`ws://127.0.0.1:${closedPort}/websockify`, new RfbReader(), AbortSignal.timeout(2_000)),
    ).rejects.toThrow(DesktopError);
  });

  test("closes the reader when the server closes the socket after opening", async () => {
    const url = startWsServer({
      onOpen(ws) {
        schedule(() => ws.close(1000), 10);
      },
    });
    const reader = new RfbReader();
    const transport = await openWebSocketTransport(url, reader, new AbortController().signal);
    try {
      await expect(reader.take(1, AbortSignal.timeout(2_000))).rejects.toThrow("socket closed");
    } finally {
      transport.close();
    }
  });

  test("aborts while waiting for open", async () => {
    const hold = deferred<void>();
    releasePendingFetch = () => hold.resolve();
    server = Bun.serve({
      port: 0,
      fetch: async () => {
        await hold.promise;
        return new Response("cancelled", { status: 400 });
      },
    });
    const controller = new AbortController();
    const reader = new RfbReader();
    const pending = openWebSocketTransport(`ws://127.0.0.1:${server.port}/websockify`, reader, controller.signal);
    schedule(() => controller.abort(new DesktopError("cancelled", "aborted open")), 15);
    await expect(pending).rejects.toThrow("aborted open");
  });
});
