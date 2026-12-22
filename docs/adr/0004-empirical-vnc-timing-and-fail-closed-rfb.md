# 0004. Empirical VNC Timing and Fail-Closed RFB

## Status

Accepted

## Context

The target desktop runs over VNC/RFB via websockify. Fast synthetic input drops clicks and reads stale frames, and mid-message stream errors can silently desynchronize subsequent RFB framing.

## Decision

Drive the remote desktop through a custom serialized, fail-closed RFB 3.8 client calibrated to measured input/repaint constraints.

- Clicks are held for `CLICK_HOLD_MS = 120` ms (clicks under 100 ms are dropped by the target desktop), and post-input captures wait for the repaint window before reading the framebuffer.
- `VncDesktopSession` serializes captures and inputs in arrival order. A failed refresh or failed send closes the session immediately; an already-aborted queued input is dropped without closing the session.
- Held chord keys release in reverse order within `RELEASE_BUDGET_MS = 1_000`, capped by the task deadline so input is never sent after expiry.
- Rectangle and Hextile bounds are validated *before* reading payloads; `FrameCoverage` tracks full-screen coverage pixel-by-pixel across overlapping rectangles. Default encodings remain Raw + CopyRect (`[0, 1]`).
- Screenshots encode to 8-bit RGBA PNG with zero external image dependencies and are written via temp file + atomic rename (`<root>/<taskId>/<sha256>.png`). Storage failures degrade to `artifact_ref: null` without invalidating the observation.

## Consequences

- Clicks and post-input captures match the target desktop's real timing behavior.
- Stream framing errors cannot corrupt later observations.
- Missing artifacts are surfaced in traces and `formatTimeline` without halting task execution.
