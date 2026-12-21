import { describe, expect, it, vi } from "vitest";
import { oncallCommand } from "../../src/oncall/cli.ts";

describe("oncallCommand", () => {
  it("rejects an invalid --start", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await oncallCommand(["--start", "yesterday-ish"])).toBe(2);
    expect(err).toHaveBeenCalledOnce();
    err.mockRestore();
  });
});
