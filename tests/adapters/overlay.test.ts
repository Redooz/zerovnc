import { describe, expect, test } from "bun:test";
import { drawNumberedBoxes } from "../../src/adapters/outbound/artifacts/overlay.ts";

function pixelAt(rgba: Uint8Array, width: number, x: number, y: number): number[] {
  const i = (y * width + x) * 4;
  return [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!, rgba[i + 3]!];
}

describe("drawNumberedBoxes", () => {
  test("rejects an RGBA buffer whose length does not match dimensions", () => {
    expect(() => drawNumberedBoxes(10, 10, new Uint8Array(12), [])).toThrow(
      "RGBA buffer does not match overlay dimensions",
    );
  });

  test("draws red 2px borders and yellow/black multi-digit labels without mutating input", () => {
    const width = 40;
    const height = 40;
    const original = new Uint8Array(width * height * 4).fill(10);
    const out = drawNumberedBoxes(width, height, original, [
      { number: 12, box: { x: 5, y: 5, w: 24, h: 20 } },
    ]);
    expect(out).not.toBe(original);
    expect(original.every((b) => b === 10)).toBe(true);

    expect(pixelAt(out, width, 28, 5)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(out, width, 28, 24)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(out, width, 5, 24)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(out, width, 6, 23)).toEqual([255, 0, 0, 255]);

    expect(pixelAt(out, width, 5, 5)).toEqual([255, 255, 0, 255]);
    expect(pixelAt(out, width, 8, 6)).toEqual([0, 0, 0, 255]);
    expect(pixelAt(out, width, 0, 0)).toEqual([10, 10, 10, 10]);
  });

  test("clips boxes and tags that extend past screen bounds and draws all digits 0-9", () => {
    const width = 20;
    const height = 20;
    const rgba = new Uint8Array(width * height * 4);
    expect(() =>
      drawNumberedBoxes(width, height, rgba, [
        { number: 34567890, box: { x: -2, y: -2, w: 30, h: 30 } },
      ]),
    ).not.toThrow();
    const out = drawNumberedBoxes(width, height, rgba, [
      { number: 3, box: { x: 18, y: 18, w: 6, h: 6 } },
    ]);
    expect(pixelAt(out, width, 18, 18)).toEqual([255, 255, 0, 255]);
    expect(pixelAt(out, width, 19, 19)).toEqual([0, 0, 0, 255]);
  });

  test("renders distinct glyphs for every digit 0-9 without mutating pixels outside the box", () => {
    const width = 100;
    const height = 20;
    const base = new Uint8Array(width * height * 4).fill(50);
    const rendered = new Set<string>();
    for (let digit = 0; digit <= 9; digit++) {
      const out = drawNumberedBoxes(width, height, base, [{ number: digit, box: { x: 2, y: 2, w: 12, h: 14 } }]);
      const sig: number[] = [];
      for (let y = 3; y < 13; y++) {
        for (let x = 3; x < 9; x++) {
          sig.push(out[(y * width + x) * 4]! === 0 ? 1 : 0);
        }
      }
      rendered.add(sig.join(""));
      expect(sig.includes(1)).toBe(true);
      expect(pixelAt(out, width, 1, 2)).toEqual([50, 50, 50, 50]);
      expect(pixelAt(out, width, 2, 1)).toEqual([50, 50, 50, 50]);
    }
    expect(rendered.size).toBe(10);

    const bordered = drawNumberedBoxes(30, 30, new Uint8Array(30 * 30 * 4).fill(9), [
      { number: 0, box: { x: 2, y: 2, w: 20, h: 20 } },
    ]);
    expect(pixelAt(bordered, 30, 15, 2)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(bordered, 30, 15, 3)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(bordered, 30, 15, 4)).toEqual([9, 9, 9, 9]);
    expect(pixelAt(bordered, 30, 15, 20)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(bordered, 30, 15, 19)).toEqual([9, 9, 9, 9]);
    expect(pixelAt(bordered, 30, 21, 10)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(bordered, 30, 20, 10)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(bordered, 30, 19, 10)).toEqual([9, 9, 9, 9]);
    expect(pixelAt(bordered, 30, 2, 18)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(bordered, 30, 3, 18)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(bordered, 30, 4, 18)).toEqual([9, 9, 9, 9]);
    const edgeClip = drawNumberedBoxes(20, 20, new Uint8Array(20 * 20 * 4), [
      { number: 1, box: { x: -1, y: -1, w: 22, h: 22 } },
    ]);
    expect(edgeClip.length).toBe(20 * 20 * 4);
    expect(pixelAt(edgeClip, 20, 0, 0)).toEqual([255, 255, 0, 255]);
    expect(pixelAt(edgeClip, 20, 19, 19)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(edgeClip, 20, 0, 19)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(edgeClip, 20, 19, 0)).toEqual([255, 0, 0, 255]);
  });
});
