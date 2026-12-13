import { describe, expect, it } from "vitest";
import { badgeText } from "./badge";

describe("badgeText", () => {
  it("hides zero, negative and non-finite counts", () => {
    expect(badgeText(0, 99)).toBeNull();
    expect(badgeText(-1, 99)).toBeNull();
    expect(badgeText(Number.NaN, 99)).toBeNull();
    expect(badgeText(Number.POSITIVE_INFINITY, 99)).toBeNull();
    expect(badgeText(Number.NEGATIVE_INFINITY, 99)).toBeNull();
  });

  it("formats counts up to max as plain numbers", () => {
    expect(badgeText(1, 99)).toBe("1");
    expect(badgeText(42, 99)).toBe("42");
    expect(badgeText(99, 99)).toBe("99");
  });

  it("caps counts over max with a plus sign", () => {
    expect(badgeText(100, 99)).toBe("99+");
    expect(badgeText(250, 99)).toBe("99+");
    expect(badgeText(10, 9)).toBe("9+");
    expect(badgeText(9, 9)).toBe("9");
  });
});
