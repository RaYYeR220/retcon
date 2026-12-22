import { describe, expect, it } from "vitest";
import { withoutFinalStop } from "../../src/report/sections.ts";

describe("withoutFinalStop", () => {
  it("drops trailing full stops and surrounding whitespace only", () => {
    expect(withoutFinalStop("  gate failed.  ")).toBe("gate failed");
    expect(withoutFinalStop("gate failed...")).toBe("gate failed");
    expect(withoutFinalStop("a.b. c.")).toBe("a.b. c");
    expect(withoutFinalStop("no stop")).toBe("no stop");
    expect(withoutFinalStop("...")).toBe("");
    expect(withoutFinalStop("")).toBe("");
  });
});
