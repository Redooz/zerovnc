import type { DesktopAccess } from "../../domain/tasks/contracts.ts";
import type { Screenshot } from "../../domain/desktop/screenshot.ts";

export interface DesktopSessionFactory {
  connect(desktop: DesktopAccess, signal: AbortSignal): Promise<DesktopSession>;
}

export interface DesktopSession {
  readonly screen: { readonly width: number; readonly height: number };
  capture(input: { readonly observationId: string; readonly signal: AbortSignal }): Promise<Screenshot>;
  pointer(input: { readonly buttons: number; readonly x: number; readonly y: number; readonly signal: AbortSignal }): Promise<void>;
  key(input: { readonly down: boolean; readonly keysym: number; readonly signal: AbortSignal }): Promise<void>;
  close(): Promise<void>;
}
