import { describe, expect, test } from "bun:test";
import { expandCompactElement, mapPerceptionReply } from "../../src/adapters/outbound/openrouter/perception-mapper.ts";
import { ModelCallError } from "../../src/application/ports/model-call-error.ts";

const SCREEN = { width: 100, height: 100 };

describe("expandCompactElement", () => {
  test("passes through primitives, null, arrays, non-compact objects, and already-expanded objects", () => {
    expect(expandCompactElement("x")).toBe("x");
    expect(expandCompactElement(null)).toBeNull();
    expect(expandCompactElement([1, 2])).toEqual([1, 2]);
    const plain = { id: "a", foo: "bar" };
    expect(expandCompactElement(plain)).toBe(plain);
    const expanded = { k: "button", kind: "button", b: [0, 0, 1, 1] };
    expect(expandCompactElement(expanded)).toBe(expanded);
  });

  test("expands compact elements with text, empty, unknown, invalid, hidden, and disabled fields", () => {
    expect(expandCompactElement({ i: "e1", l: "Save", k: "button", b: [1, 2, 10, 20], v: "ok", h: 1, d: 1 })).toEqual({
      id: "e1",
      label: "Save",
      kind: "button",
      value: { state: "text", text: "ok" },
      box: { x: 1, y: 2, w: 10, h: 20 },
      visible: false,
      disabled: true,
    });
    expect(expandCompactElement({ i: "e2", k: "text_field", b: [0, 0, 5, 5], s: "empty", h: true, d: true })).toMatchObject({
      label: "",
      value: { state: "empty" },
      visible: false,
      disabled: true,
    });
    expect(expandCompactElement({ i: "e3", k: "text_field", b: [0, 0, 5, 5], s: "unknown" })).toMatchObject({
      value: { state: "unknown" },
      visible: true,
    });
    expect(expandCompactElement({ i: "e4", k: "text_field", b: [0, 0, 5], s: "bogus" })).toMatchObject({
      value: { state: "invalid" },
      box: undefined,
    });
    expect(expandCompactElement({ i: "e5", k: "text_field", b: [0, 0, 5, 5], v: 123 })).toMatchObject({
      value: { state: "invalid" },
    });
  });
});

describe("mapPerceptionReply", () => {
  test("rejects non-JSON and replies missing an elements list", () => {
    expect(() => mapPerceptionReply("not json", SCREEN)).toThrow(ModelCallError);
    expect(() => mapPerceptionReply('{"foo":1}', SCREEN)).toThrow("elements list");
  });

  test("repairs invalid value states, rejects schema/duplicate/bounds errors, caps notes at 10, and filters relations", () => {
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
