import { describe, expect, it } from "vitest";
import {
  autoUiScale,
  BASE_WINDOW_HEIGHT,
  BASE_WINDOW_WIDTH,
  isUiScaleSetting,
  UI_SCALE_PERCENTS,
  uiScaleFactor,
} from "./ui-scale";

describe("autoUiScale", () => {
  it("stays at 1 up to the opening size and below it", () => {
    expect(autoUiScale(BASE_WINDOW_WIDTH, BASE_WINDOW_HEIGHT)).toBe(1);
    expect(autoUiScale(1024, 700)).toBe(1);
    expect(autoUiScale(3000, 790)).toBe(1);
    expect(autoUiScale(1270, 2000)).toBe(1);
  });

  it("follows the smaller of the two ratios, in steps of 0.05", () => {
    // 2000x1125: width ratio 1.5625, height ratio 1.406, so the height decides.
    expect(autoUiScale(2000, 1125)).toBe(1.4);
    expect(autoUiScale(1920, 1080)).toBe(1.35);
    expect(autoUiScale(1600, 1000)).toBe(1.25);
    expect(autoUiScale(1400, 2000)).toBe(1.1);
  });

  it("is capped at 2", () => {
    expect(autoUiScale(3840, 2160)).toBe(2);
    expect(autoUiScale(10000, 10000)).toBe(2);
  });

  it("gives whole 0.05 steps without float noise", () => {
    for (let width = 1280; width <= 4000; width += 37) {
      const factor = autoUiScale(width, width * 0.625);
      expect(Math.round(factor * 100) % 5).toBe(0);
      expect(factor).toBeGreaterThanOrEqual(1);
      expect(factor).toBeLessThanOrEqual(2);
    }
  });

  it("reads nonsense sizes as 1", () => {
    expect(autoUiScale(0, 800)).toBe(1);
    expect(autoUiScale(Number.NaN, 800)).toBe(1);
    expect(autoUiScale(-5, -5)).toBe(1);
  });
});

describe("uiScaleFactor", () => {
  it("uses a fixed percentage as it is, whatever the window", () => {
    expect(uiScaleFactor("150", 1024, 700)).toBe(1.5);
    expect(uiScaleFactor("90", 3840, 2160)).toBe(0.9);
    expect(uiScaleFactor("200", 1280, 800)).toBe(2);
  });

  it("asks the auto rule for auto", () => {
    expect(uiScaleFactor("auto", 2000, 1125)).toBe(1.4);
  });
});

describe("isUiScaleSetting", () => {
  it("accepts auto and the listed percentages only", () => {
    expect(isUiScaleSetting("auto")).toBe(true);
    for (const percent of UI_SCALE_PERCENTS) expect(isUiScaleSetting(String(percent))).toBe(true);
    for (const bad of ["", "Auto", "135", "300", "1.5"]) expect(isUiScaleSetting(bad)).toBe(false);
  });
});
