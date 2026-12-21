import { describe, expect, it } from "vitest";
import { quantityEquals } from "../../src/domain/quantity.ts";

describe("quantityEquals", () => {
  it.each([
    ["128Mi", "134217728"],
    ["0.5", "500m"],
    ["1Gi", "1024Mi"],
    ["1k", "1000"],
    ["1M", "1000k"],
    ["1G", "1000M"],
    ["1T", "1000G"],
    ["1P", "1000T"],
    ["1Ki", "1024"],
    ["1Ti", "1024Gi"],
    ["1Pi", "1024Ti"],
    ["1", 1],
    ["200m", "0.2"],
    [".5", "500m"],
  ])("%s equals %s", (a, b) => {
    expect(quantityEquals(a, b)).toBe(true);
  });

  it("distinguishes different quantities", () => {
    expect(quantityEquals("128Mi", "160Mi")).toBe(false);
    expect(quantityEquals("100m", "1")).toBe(false);
  });

  it("falls back to deep equality for non-quantities", () => {
    expect(quantityEquals("abc", "abc")).toBe(true);
    expect(quantityEquals("abc", "abd")).toBe(false);
    expect(quantityEquals("abc", "1")).toBe(false);
    expect(quantityEquals({ a: [1] }, { a: [1] })).toBe(true);
    expect(quantityEquals({ a: 1 }, { a: 2 })).toBe(false);
    expect(quantityEquals(null, undefined)).toBe(false);
    expect(quantityEquals(true, true)).toBe(true);
  });
});
