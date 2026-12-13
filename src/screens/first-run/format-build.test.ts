import { describe, expect, it } from "vitest";
import type { GameBuild } from "@/catalogue/types";
import {
  findKnownBuild,
  formatBuildOption,
  formatShortDate,
  sortBuildsNewestFirst,
} from "./format-build";

describe("sortBuildsNewestFirst", () => {
  it("sorts by date descending and breaks ties by build number descending", () => {
    const input: GameBuild[] = [
      { build: 27170000, date: "2026-10-15", label: null },
      { build: 27174492, date: "2026-11-30", label: "current" },
      { build: 27174500, date: "2026-11-30", label: "hotfix" },
      { build: 27180000, date: "2026-12-02", label: "beta" },
    ];

    const sorted = sortBuildsNewestFirst(input);

    expect(sorted.map((entry) => entry.build)).toEqual([
      27180000,
      27174500,
      27174492,
      27170000,
    ]);
  });

  it("does not mutate the input array", () => {
    const input: GameBuild[] = [
      { build: 100, date: "2026-01-01", label: null },
      { build: 200, date: "2026-06-01", label: "current" },
    ];
    const snapshot = [...input];

    const sorted = sortBuildsNewestFirst(input);

    expect(sorted).not.toBe(input);
    expect(input).toEqual(snapshot);
  });

  it("handles an empty list", () => {
    expect(sortBuildsNewestFirst([])).toEqual([]);
  });
});

describe("formatShortDate", () => {
  it("formats double-digit and single-digit days without a leading zero", () => {
    expect(formatShortDate("2026-11-30")).toBe("30 Nov 2026");
    expect(formatShortDate("2026-12-02")).toBe("2 Dec 2026");
    expect(formatShortDate("2026-01-09")).toBe("9 Jan 2026");
    expect(formatShortDate("2024-02-29")).toBe("29 Feb 2024");
  });

  it("falls back to the original input when malformed or out of calendar range", () => {
    expect(formatShortDate("2026-02-29")).toBe("2026-02-29");
    expect(formatShortDate("2026-13-01")).toBe("2026-13-01");
    expect(formatShortDate("2026-00-10")).toBe("2026-00-10");
    expect(formatShortDate("2026-11-31")).toBe("2026-11-31");
    expect(formatShortDate("not-a-date")).toBe("not-a-date");
    expect(formatShortDate("")).toBe("");
  });
});

describe("formatBuildOption", () => {
  it("includes build, short date, and label when present", () => {
    expect(
      formatBuildOption({
        build: 27174492,
        date: "2026-11-30",
        label: "current",
      }),
    ).toBe("27174492 · 30 Nov 2026 · current");
  });

  it("omits the label part when null or blank", () => {
    expect(
      formatBuildOption({
        build: 27170000,
        date: "2026-12-02",
        label: null,
      }),
    ).toBe("27170000 · 2 Dec 2026");

    expect(
      formatBuildOption({
        build: 27170000,
        date: "2026-12-02",
        label: "   ",
      }),
    ).toBe("27170000 · 2 Dec 2026");
  });
});

describe("findKnownBuild", () => {
  const builds: GameBuild[] = [
    { build: 27174492, date: "2026-11-30", label: "current" },
    { build: 27170000, date: "2026-10-15", label: null },
  ];

  it("returns the matching build entry when present", () => {
    expect(findKnownBuild(builds, 27174492)).toEqual(builds[0]);
  });

  it("returns undefined when build is null or not found", () => {
    expect(findKnownBuild(builds, null)).toBeUndefined();
    expect(findKnownBuild(builds, 99999999)).toBeUndefined();
  });
});
