# 0003. Desktop Input Timing and RFB Protocol

## Status

Accepted

## Context

The agent operates a real remote desktop over VNC/RFB (via websockify WebSockets). Empirical observation on the target desktop showed specific input and repaint constraints that standard fast synthetic input violates, and partial stream failures can corrupt framing state.

## Decision

1. **Empirical timing rules:**
   - Clicks are held for `CLICK_HOLD_MS = 120` ms because clicks held under 100 ms are ignored by the target desktop.
   - After any desktop input, the next capture waits for the repaint window (up to 1 second) before reading the framebuffer.
2. **Serialized, fail-closed sessions:**
   - `RfbReader` allows at most one pending read at a time and checks `signal.aborted` even when bytes are already buffered.
   - `VncDesktopSession` serializes all captures and input operations in arrival order.
   - A failed refresh closes the session immediately because the byte stream may be mid-message.
   - An input whose `AbortSignal` has already fired when it reaches the wire is dropped without closing the session; a send failure closes the session.
3. **Safe release of held inputs:**
   - Pressed chord keys are released in reverse order.
   - Cleanup ignores the cancelled lease signal so it can still release held keys/buttons, but is bounded by `RELEASE_BUDGET_MS = 1_000` and capped by the task deadline so input is never sent past the deadline.
4. **RFB 3.8 wire protocol:**
   - Supports None and VNC (DES challenge/response with bit-reversed key bytes, padded/truncated to 8 bytes) security.
   - Negotiates 32 bpp, depth 24, little-endian true colour (`B, G, R, pad`), converted to an immutable row-major RGBA `Screenshot` snapshot on capture.
   - `refresh()` requests the full screen and tracks `FrameCoverage` per pixel so overlapping rectangles count once and partial updates keep waiting.
   - Rectangle and Hextile tile bounds are validated *before* reading payloads so malformed rectangles cannot consume or desync the stream.
   - `CopyRect` supports overlapping source/destination regions.
   - `Hextile` carries background/foreground colors across tiles of the same rectangle until overridden.
   - X11 keysyms map Latin-1 code points directly and other Unicode code points to `0x01000000 + codePoint`.
5. **Artifacts and imaging:**
   - PNG encoding uses 8-bit RGBA (color type 6, no filtering) with zero external image dependencies.
   - Numbered-box overlays render into a copy of the RGBA buffer using a built-in 3×5 digit font (leaving the original screenshot buffer untouched).
   - `FileArtifactStore` writes content-addressed files (`<root>/<taskId>/<sha256>.png`) via temp file + atomic rename so readers never see partial images.
   - Missing screenshot artifacts (timeout or storage error) do not invalidate an observation; they are recorded as an `error` trace event and `artifact_ref: null`, and flagged in `formatTimeline`.

## Consequences

- Input events are reliable against the target desktop's click-hold and repaint behavior.
- Mid-message stream errors cannot silently corrupt subsequent captures.
- Artifact storage remains verifiable by content hash and never blocks task progress.
- Default RFB encoding choice (`Raw` + `CopyRect` instead of `Hextile`) is tracked as a workaround issue in GitHub.
