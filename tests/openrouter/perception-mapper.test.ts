import { describe, expect, test } from "bun:test";
import { mapPerceptionReply } from "../../src/adapters/outbound/openrouter/perception-mapper.ts";
import { ModelCallError } from "../../src/application/ports/model-call-error.ts";

const SCREEN = { width: 100, height: 100 };

describe("mapPerceptionReply", () => {
  test("rejects non-JSON and replies missing an elements list", () => {
    expect(() => mapPerceptionReply("not json", SCREEN)).toThrow(ModelCallError);
    expect(() => mapPerceptionReply('{"foo":1}', SCREEN)).toThrow("elements list");
  });

  test("maps compact elements across text, empty, unknown, invalid, hidden, and disabled states", () => {
    const reply = JSON.stringify({
      elements: [
        { i: "e1", l: "Save", k: "button", b: [1, 2, 10, 20], v: "ok", h: 1, d: 1 },
        { i: "e2", k: "text_field", b: [0, 0, 5, 5], s: "empty", h: true, d: true },
        { i: "e3", k: "text_field", b: [10, 0, 5, 5], s: "unknown" },
        { i: "e4", k: "text_field", b: [20, 0, 5], s: "bogus" },
        { i: "e5", k: "text_field", b: [30, 0, 5, 5], v: 123 },
        { i: "e6", l: "Plain", k: "button", b: [40, 0, 5, 5] },
        { id: "full", label: "Full", kind: "button", value: { state: "not_applicable" }, box: { x: 50, y: 0, w: 5, h: 5 }, visible: true },
        { i: "e7", l: "Flags", k: "button", b: [60, 0, 5, 5], h: 0, d: 0 },
      ],
      relations: [],
    });
    const draft = mapPerceptionReply(reply, SCREEN);
    expect(draft.elements.find((e) => e.id === "e1")).toMatchObject({
      label: "Save",
      kind: "button",
      value: { state: "text", text: "ok" },
      box: { x: 1, y: 2, w: 10, h: 20 },
      visible: false,
      disabled: true,
    });
    expect(draft.elements.find((e) => e.id === "e2")).toMatchObject({
      label: "",
      value: { state: "empty" },
      visible: false,
      disabled: true,
    });
    expect(draft.elements.find((e) => e.id === "e3")).toMatchObject({
      value: { state: "unknown" },
      visible: true,
    });
    expect(draft.elements.find((e) => e.id === "e4")).toBeUndefined();
    expect(draft.elements.find((e) => e.id === "e5")).toMatchObject({
      value: { state: "unknown" },
    });
    expect(draft.elements.find((e) => e.id === "e6")).toMatchObject({
      label: "Plain",
      value: { state: "not_applicable" },
      visible: true,
    });
    expect(draft.elements.find((e) => e.id === "full")).toMatchObject({ label: "Full", kind: "button", visible: true });
    expect(draft.elements.find((e) => e.id === "e7")).toMatchObject({ visible: true });
    expect(draft.elements.find((e) => e.id === "e7")?.disabled).toBeUndefined();
    expect(draft.rejectedElements).toBe(1);
    expect(draft.rejections?.some((r) => r.startsWith("e5:") && r.includes("repaired to unknown"))).toBe(true);
  });

  test("caps rejection notes at 10, rejects duplicate/oob/schema errors, and filters invalid relations", () => {
    const fenced = "```json\n" + JSON.stringify({
      elements: [
        { i: "e1", l: "Save", k: "button", b: [1, 1, 10, 10], v: 999 },
        { i: "e2", l: "Name", k: "text_field", b: [1, 15, 10, 10] },
        { i: "dup", l: "A", k: "button", b: [1, 30, 5, 5] },
        { i: "dup", l: "B", k: "button", b: [1, 40, 5, 5] },
        { i: "oob", l: "Out", k: "button", b: [95, 95, 10, 10] },
        ...Array.from({ length: 12 }, (_, idx) => ({ nope: idx })),
      ],
      relations: [
        ["labels", "e2", "e1"],
        ["labels", "e1", "e1"],
        ["labels", "e1", "missing"],
        ["bad_kind", "e1", "e2"],
        { kind: "header_of", from: "e1", to: "e2" },
      ],
    }) + "\n```";
    const draft = mapPerceptionReply(fenced, SCREEN);
    expect(draft.elements.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(draft.elements[0]?.value).toEqual({ state: "unknown" });
    expect(draft.relations).toEqual([
      { kind: "labels", from: "e2", to: "e1" },
      { kind: "header_of", from: "e1", to: "e2" },
    ]);
    expect(draft.rejectedElements).toBe(15);
    expect(draft.rejections).toHaveLength(10);
    expect(draft.rejections?.[0]).toContain("repaired to unknown");
    expect(draft.rejections?.[1]).toContain("duplicate id");
    expect(draft.rejections?.some((r) => r.startsWith("oob:"))).toBe(true);
    expect(draft.rejections?.some((r) => r.startsWith("(no id):"))).toBe(true);
  });
});
