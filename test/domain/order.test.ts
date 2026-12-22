import { describe, expect, it } from "vitest";
import { compareCodeUnits } from "../../src/domain/order.ts";

describe("compareCodeUnits", () => {
  it("orders like the default sort: by code unit, upper case before lower case", () => {
    const input = ["b", "a", "Z", "é", "10", "9", "2026-12-21T01:00:00Z", "2026-12-21T00:59:59Z", ""];
    expect([...input].sort(compareCodeUnits)).toEqual([...input].sort());
    expect([...input].sort(compareCodeUnits).slice(0, 4)).toEqual(["", "10", "2026-12-21T00:59:59Z", "2026-12-21T01:00:00Z"]);
    expect(["a", "Z"].sort(compareCodeUnits)).toEqual(["Z", "a"]);
  });

  it("returns 0 for equal strings", () => {
    expect(compareCodeUnits("x", "x")).toBe(0);
  });
});
