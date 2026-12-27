import { describe, expect, it } from "vitest";
import { needsNewerRedline } from "./redline-version";

describe("needsNewerRedline", () => {
  it("compares by number, part by part", () => {
    expect(needsNewerRedline({ needsRedline: "0.4.0" }, "0.3.1")).toBe(true);
    expect(needsNewerRedline({ needsRedline: "0.4.0" }, "0.4.0")).toBe(false);
    expect(needsNewerRedline({ needsRedline: "0.4.0" }, "0.10.0")).toBe(false);
    expect(needsNewerRedline({ needsRedline: "0.4.0" }, "1.0.0")).toBe(false);
  });

  it("asks for nothing without a need or a known version, and is strict about nonsense", () => {
    expect(needsNewerRedline({}, "0.3.1")).toBe(false);
    expect(needsNewerRedline(null, "0.3.1")).toBe(false);
    expect(needsNewerRedline({ needsRedline: "0.4.0" }, null)).toBe(false);
    expect(needsNewerRedline({ needsRedline: "soon" }, "0.3.1")).toBe(true);
  });
});
