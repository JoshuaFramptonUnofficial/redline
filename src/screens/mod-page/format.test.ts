import { describe, expect, it } from "vitest";
import type { CataloguePart } from "@/catalogue/types";
import {
  areAllOptionalPartsSelected,
  clampInstallPercent,
  formatBytes,
  formatCount,
  formatDownloadBytesPair,
  formatInstallStage,
  formatPausedSummary,
  formatShortDate,
  initialOptionalParts,
  selectedPackPartIds,
  toggleAllOptionalParts,
} from "./format";

describe("formatShortDate", () => {
  it("formats ISO dates and UTC timestamps without a leading zero on the day", () => {
    expect(formatShortDate("2026-12-07")).toBe("7 Dec");
    expect(formatShortDate("2026-12-07T12:00:00Z")).toBe("7 Dec");
    expect(formatShortDate("2026-01-01")).toBe("1 Jan");
    expect(formatShortDate("2026-06-15T23:30:00Z")).toBe("15 Jun");
  });

  it("converts offset timestamps to UTC", () => {
    expect(formatShortDate("2026-12-07T23:30:00-02:00")).toBe("8 Dec");
  });

  it("returns an em dash for empty or invalid dates", () => {
    expect(formatShortDate("")).toBe("—");
    expect(formatShortDate("   ")).toBe("—");
    expect(formatShortDate("not-a-date")).toBe("—");
    expect(formatShortDate("2026-02-30")).toBe("—");
    expect(formatShortDate("2026-13-01")).toBe("—");
  });
});

describe("formatBytes", () => {
  it("returns an em dash for zero, negative, or non-finite values", () => {
    expect(formatBytes(0)).toBe("—");
    expect(formatBytes(-128)).toBe("—");
    expect(formatBytes(Number.NaN)).toBe("—");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("—");
  });

  it("formats bytes, kilobytes, megabytes, and gigabytes cleanly", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(Math.round(14.2 * 1024))).toBe("14.2 KB");
    expect(formatBytes(Math.round(322.5 * 1024 * 1024))).toBe("322.5 MB");
    expect(formatBytes(Math.round(1.2 * 1024 * 1024 * 1024))).toBe("1.2 GB");
  });

  it("formats sizes above 2 GiB (up to the 5 GiB download cap) without wrapping", () => {
    const GIB = 1024 * 1024 * 1024;
    // 2 GiB and 4 GiB are where a signed or unsigned 32-bit number would wrap.
    expect(formatBytes(2 * GIB)).toBe("2 GB");
    expect(formatBytes(2 * GIB + 1)).toBe("2 GB");
    expect(formatBytes(4 * GIB)).toBe("4 GB");
    expect(formatBytes(4.5 * GIB)).toBe("4.5 GB");
    expect(formatBytes(5 * GIB)).toBe("5 GB");
    expect(formatBytes(10 * GIB)).toBe("10 GB");
    expect(Number.isSafeInteger(5 * GIB)).toBe(true);
  });

  it("promotes values that round up to 1024 into the next unit", () => {
    expect(formatBytes(1024 * 1024 - 1)).toBe("1 MB");
  });
});

describe("formatCount", () => {
  it("formats small counts directly and clamps invalid or negative values to zero", () => {
    expect(formatCount(-5)).toBe("0");
    expect(formatCount(Number.NaN)).toBe("0");
    expect(formatCount(0)).toBe("0");
    expect(formatCount(42)).toBe("42");
    expect(formatCount(999)).toBe("999");
  });

  it("formats thousands and millions while dropping trailing .0", () => {
    expect(formatCount(1_000)).toBe("1k");
    expect(formatCount(1_200)).toBe("1.2k");
    expect(formatCount(12_000)).toBe("12k");
    expect(formatCount(12_400)).toBe("12.4k");
    expect(formatCount(999_950)).toBe("1M");
    expect(formatCount(1_000_000)).toBe("1M");
    expect(formatCount(1_200_000)).toBe("1.2M");
  });
});

describe("pack-part selection helpers", () => {
  const parts: CataloguePart[] = [
    { modId: "mod.required-a", required: true },
    { modId: "mod.optional-a", required: false },
    { modId: "mod.required-b", required: true },
    { modId: "mod.optional-b", required: false },
  ];

  const requiredOnly: CataloguePart[] = [
    { modId: "mod.required-a", required: true },
  ];

  it("starts with all optional parts unticked", () => {
    const initial = initialOptionalParts(parts);
    expect(initial.size).toBe(0);
    expect(areAllOptionalPartsSelected(parts, initial)).toBe(false);
    expect(selectedPackPartIds(parts, initial)).toEqual([
      "mod.required-a",
      "mod.required-b",
    ]);
  });

  it("toggles all optional parts on and off", () => {
    const allSelected = toggleAllOptionalParts(parts, true);
    expect([...allSelected]).toEqual(["mod.optional-a", "mod.optional-b"]);
    expect(areAllOptionalPartsSelected(parts, allSelected)).toBe(true);
    expect(selectedPackPartIds(parts, allSelected)).toEqual([
      "mod.required-a",
      "mod.optional-a",
      "mod.required-b",
      "mod.optional-b",
    ]);

    const noneSelected = toggleAllOptionalParts(parts, false);
    expect(noneSelected.size).toBe(0);
    expect(areAllOptionalPartsSelected(parts, noneSelected)).toBe(false);
  });

  it("handles partial optional selection and required-only packs", () => {
    const partial = new Set(["mod.optional-b"]);
    expect(areAllOptionalPartsSelected(parts, partial)).toBe(false);
    expect(selectedPackPartIds(parts, partial)).toEqual([
      "mod.required-a",
      "mod.required-b",
      "mod.optional-b",
    ]);

    expect(areAllOptionalPartsSelected(requiredOnly, new Set())).toBe(false);
    expect(toggleAllOptionalParts(requiredOnly, true).size).toBe(0);
    expect(selectedPackPartIds(requiredOnly, new Set())).toEqual([
      "mod.required-a",
    ]);
  });
});

describe("install progress helpers", () => {
  it("maps each install stage to its single-word label", () => {
    expect(formatInstallStage("downloading")).toBe("Downloading");
    expect(formatInstallStage("paused")).toBe("Paused");
    expect(formatInstallStage("verifying")).toBe("Checking");
    expect(formatInstallStage("scanning")).toBe("Scanning");
    expect(formatInstallStage("installing")).toBe("Installing");
  });

  it("formats paused download summary and byte progress pairs", () => {
    const GIB = 1024 * 1024 * 1024;
    expect(formatDownloadBytesPair(Math.round(1.2 * GIB), Math.round(2.8 * GIB))).toBe(
      "1.2 GB / 2.8 GB",
    );
    expect(formatDownloadBytesPair(0, Math.round(2 * GIB))).toBe("0 B / 2 GB");
    expect(formatDownloadBytesPair(100, 0)).toBeNull();
    expect(
      formatPausedSummary({
        percent: 42,
        downloadedBytes: Math.round(1.2 * GIB),
        totalBytes: Math.round(2.8 * GIB),
      }),
    ).toBe("Paused · 42% (1.2 GB / 2.8 GB)");
    expect(
      formatPausedSummary({
        percent: 55,
        downloadedBytes: 0,
        totalBytes: 0,
      }),
    ).toBe("Paused · 55%");
  });

  it("clamps and rounds install progress percentages to 0..100", () => {
    expect(clampInstallPercent(-10)).toBe(0);
    expect(clampInstallPercent(Number.NaN)).toBe(0);
    expect(clampInstallPercent(41.6)).toBe(42);
    expect(clampInstallPercent(100)).toBe(100);
    expect(clampInstallPercent(145)).toBe(100);
  });
});
