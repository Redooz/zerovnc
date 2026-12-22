import { DesktopError } from "../../../domain/desktop/errors.ts";
import { vncAuthResponse } from "./rfb-des.ts";
import { RfbFramebuffer } from "./rfb-framebuffer.ts";
import type { RfbReader } from "./rfb-reader.ts";
import type { ByteTransport } from "./rfb-transport.ts";

const SECURITY_NONE = 1;
const SECURITY_VNC = 2;
const CLIENT_SET_PIXEL_FORMAT = 0;
const CLIENT_SET_ENCODINGS = 2;
export const MAX_REASON_BYTES = 4096;

const PIXEL_FORMAT = Uint8Array.of(32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export async function negotiateVersion(
  transport: ByteTransport,
  reader: RfbReader,
  signal: AbortSignal,
): Promise<void> {
  const version = decoder.decode(await reader.take(12, signal));
  if (!version.startsWith("RFB ")) {
    throw new DesktopError("protocol_error", "server did not send an RFB version");
  }
  transport.send(encoder.encode("RFB 003.008\n"));
}

export async function authenticateSecurity(
  transport: ByteTransport,
  reader: RfbReader,
  password: string,
  signal: AbortSignal,
): Promise<void> {
  const securityCount = (await reader.take(1, signal))[0]!;
  if (securityCount === 0) {
    throw new DesktopError("authentication_failed", await readReason(reader, signal));
  }
  const types = await reader.take(securityCount, signal);
  if (types.includes(SECURITY_VNC)) {
    transport.send(Uint8Array.of(SECURITY_VNC));
    const challenge = await reader.take(16, signal);
    transport.send(vncAuthResponse(password, challenge));
  } else if (types.includes(SECURITY_NONE)) {
    transport.send(Uint8Array.of(SECURITY_NONE));
  } else {
    throw new DesktopError("authentication_failed", "desktop offers no supported security type");
  }

  const result = view(await reader.take(4, signal)).getUint32(0);
  if (result !== 0) {
    throw new DesktopError("authentication_failed", await readReason(reader, signal));
  }
}

export async function readServerInit(
  transport: ByteTransport,
  reader: RfbReader,
  encodings: readonly number[],
  signal: AbortSignal,
): Promise<RfbFramebuffer> {
  transport.send(Uint8Array.of(1));
  const initView = view(await reader.take(24, signal));
  const framebuffer = new RfbFramebuffer(initView.getUint16(0), initView.getUint16(2));
  const nameLength = initView.getUint32(20);
  if (nameLength > MAX_REASON_BYTES) {
    throw new DesktopError("protocol_error", "desktop name is too long");
  }
  await reader.take(nameLength, signal);
  transport.send(setPixelFormatMessage());
  transport.send(setEncodingsMessage(encodings));
  return framebuffer;
}

async function readReason(reader: RfbReader, signal: AbortSignal): Promise<string> {
  const length = view(await reader.take(4, signal)).getUint32(0);
  if (length > MAX_REASON_BYTES) return "server rejected the connection";
  return decoder.decode(await reader.take(length, signal)) || "server rejected the connection";
}

function setPixelFormatMessage(): Uint8Array {
  const message = new Uint8Array(20);
  message[0] = CLIENT_SET_PIXEL_FORMAT;
  message.set(PIXEL_FORMAT, 4);
  return message;
}

function setEncodingsMessage(encodings: readonly number[]): Uint8Array {
  const message = new Uint8Array(4 + 4 * encodings.length);
  const v = view(message);
  message[0] = CLIENT_SET_ENCODINGS;
  v.setUint16(2, encodings.length);
  encodings.forEach((encoding, index) => v.setInt32(4 + 4 * index, encoding));
  return message;
}
