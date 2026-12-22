import { abortError, DesktopError } from "../../../domain/desktop/errors.ts";
import { RfbFramebuffer } from "./rfb-framebuffer.ts";
import { authenticateSecurity, MAX_REASON_BYTES, negotiateVersion, readServerInit, view } from "./rfb-handshake.ts";
import { decodeHextile, ENCODING_HEXTILE } from "./rfb-hextile.ts";
import type { RfbReader } from "./rfb-reader.ts";
import type { ByteTransport } from "./rfb-transport.ts";

const ENCODING_RAW = 0;
const ENCODING_COPYRECT = 1;
export const DEFAULT_ENCODINGS: readonly number[] = [ENCODING_RAW, ENCODING_COPYRECT];
const CLIENT_UPDATE_REQUEST = 3;
const CLIENT_KEY_EVENT = 4;
const CLIENT_POINTER_EVENT = 5;
const SERVER_FRAMEBUFFER_UPDATE = 0;
const SERVER_SET_COLOUR_MAP = 1;
const SERVER_BELL = 2;
const SERVER_CUT_TEXT = 3;

export interface EstablishOptions {
  readonly transport: ByteTransport;
  readonly reader: RfbReader;
  readonly password: string;
  readonly signal: AbortSignal;
  readonly encodings?: readonly number[];
}

export class RfbConnection {
  private revision = 0;
  private closed = false;

  private constructor(
    private readonly transport: ByteTransport,
    private readonly reader: RfbReader,
    readonly framebuffer: RfbFramebuffer,
  ) {}

  get bytesReceived(): number {
    return this.reader.receivedBytes;
  }

  get frameRevision(): number {
    return this.revision;
  }

  static async establish(options: EstablishOptions): Promise<RfbConnection> {
    const { transport, reader, password, signal } = options;
    const encodings = options.encodings ?? DEFAULT_ENCODINGS;
    await negotiateVersion(transport, reader, signal);
    await authenticateSecurity(transport, reader, password, signal);
    const framebuffer = await readServerInit(transport, reader, encodings, signal);
    return new RfbConnection(transport, reader, framebuffer);
  }

  async refresh(signal: AbortSignal): Promise<void> {
    this.assertOpen();
    if (signal.aborted) throw abortError(signal);
    const { width, height } = this.framebuffer;
    const coverage = new FrameCoverage(width, height);
    this.transport.send(updateRequestMessage(false, 0, 0, width, height));
    while (!coverage.complete) {
      if (signal.aborted) throw abortError(signal);
      await this.readServerMessage(signal, coverage);
    }
  }

  pointer(buttons: number, x: number, y: number): void {
    this.assertOpen();
    const { width, height } = this.framebuffer;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
      throw new DesktopError("protocol_error", "pointer position is outside the screen");
    }
    if (!Number.isInteger(buttons) || buttons < 0 || buttons > 255) {
      throw new DesktopError("protocol_error", "invalid pointer button mask");
    }
    this.transport.send(pointerEventMessage(buttons, x, y));
  }

  key(down: boolean, keysym: number): void {
    this.assertOpen();
    if (!Number.isInteger(keysym) || keysym < 0 || keysym > 0xffffffff) {
      throw new DesktopError("protocol_error", "invalid keysym");
    }
    this.transport.send(keyEventMessage(down, keysym));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.transport.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new DesktopError("disconnected", "desktop connection already closed");
  }

  private async readServerMessage(signal: AbortSignal, coverage: FrameCoverage): Promise<void> {
    const type = (await this.reader.take(1, signal))[0]!;
    switch (type) {
      case SERVER_FRAMEBUFFER_UPDATE:
        return this.readFramebufferUpdate(signal, coverage);
      case SERVER_SET_COLOUR_MAP: {
        const header = view(await this.reader.take(5, signal));
        await this.reader.take(6 * header.getUint16(3), signal);
        return;
      }
      case SERVER_BELL:
        return;
      case SERVER_CUT_TEXT: {
        const length = view(await this.reader.take(7, signal)).getUint32(3);
        if (length > MAX_REASON_BYTES * 64) {
          throw new DesktopError("protocol_error", "clipboard message is too long");
        }
        await this.reader.take(length, signal);
        return;
      }
      default:
        throw new DesktopError("protocol_error", `unknown server message type ${type}`);
    }
  }

  private async readFramebufferUpdate(signal: AbortSignal, coverage: FrameCoverage): Promise<void> {
    const header = view(await this.reader.take(3, signal));
    const count = header.getUint16(1);
    for (let i = 0; i < count; i++) {
      const rect = await decodeRectangle(this.reader, this.framebuffer, signal);
      coverage.mark(rect.x, rect.y, rect.w, rect.h);
    }
    this.revision++;
  }
}

async function decodeRectangle(
  reader: RfbReader,
  framebuffer: RfbFramebuffer,
  signal: AbortSignal,
): Promise<{ readonly x: number; readonly y: number; readonly w: number; readonly h: number }> {
  const rect = view(await reader.take(12, signal));
  const x = rect.getUint16(0);
  const y = rect.getUint16(2);
  const w = rect.getUint16(4);
  const h = rect.getUint16(6);
  const encoding = rect.getInt32(8);
  if (encoding === ENCODING_HEXTILE) {
    framebuffer.assertRect(x, y, w, h);
    await decodeHextile(reader, framebuffer, { x, y, w, h }, signal);
  } else if (encoding === ENCODING_RAW) {
    framebuffer.assertRect(x, y, w, h);
    const data = await reader.take(w * h * 4, signal);
    framebuffer.putRaw(x, y, w, h, data);
  } else if (encoding === ENCODING_COPYRECT) {
    framebuffer.assertRect(x, y, w, h);
    const source = view(await reader.take(4, signal));
    framebuffer.assertRect(source.getUint16(0), source.getUint16(2), w, h);
    framebuffer.copy(x, y, w, h, source.getUint16(0), source.getUint16(2));
  } else {
    throw new DesktopError("protocol_error", `unsupported encoding ${encoding}`);
  }
  return { x, y, w, h };
}

class FrameCoverage {
  private readonly seen: Uint8Array;
  private written = 0;

  constructor(
    private readonly width: number,
    private readonly height: number,
  ) {
    this.seen = new Uint8Array(width * height);
  }

  get complete(): boolean {
    return this.written === this.width * this.height;
  }

  mark(x: number, y: number, w: number, h: number): void {
    for (let row = y; row < y + h; row++) {
      for (let col = x; col < x + w; col++) {
        const index = row * this.width + col;
        if (this.seen[index] === 0) {
          this.seen[index] = 1;
          this.written++;
        }
      }
    }
  }
}

function pointerEventMessage(buttons: number, x: number, y: number): Uint8Array {
  const message = new Uint8Array(6);
  const v = view(message);
  message[0] = CLIENT_POINTER_EVENT;
  message[1] = buttons;
  v.setUint16(2, x);
  v.setUint16(4, y);
  return message;
}

function keyEventMessage(down: boolean, keysym: number): Uint8Array {
  const message = new Uint8Array(8);
  const v = view(message);
  message[0] = CLIENT_KEY_EVENT;
  message[1] = down ? 1 : 0;
  v.setUint32(4, keysym);
  return message;
}

function updateRequestMessage(incremental: boolean, x: number, y: number, w: number, h: number): Uint8Array {
  const message = new Uint8Array(10);
  const v = view(message);
  message[0] = CLIENT_UPDATE_REQUEST;
  message[1] = incremental ? 1 : 0;
  v.setUint16(2, x);
  v.setUint16(4, y);
  v.setUint16(6, w);
  v.setUint16(8, h);
  return message;
}
