import { describe, expect, it } from "vitest";
import { formatScanFileResult } from "./scan-file-row";

describe("formatScanFileResult", () => {
  it("says nothing when the picker was closed", () => {
    expect(formatScanFileResult({ outcome: "cancelled" })).toBeNull();
  });

  it("names the file and says Defender found nothing known, never that it is safe", () => {
    const message = formatScanFileResult({
      outcome: "clean",
      fileName: "Project-05-Revive-v2.2.1.wotwmod",
    });
    expect(message).toEqual({
      tone: "clean",
      text: "Defender found nothing known in Project-05-Revive-v2.2.1.wotwmod.",
    });
  });

  it("marks a finding as a caution and says nothing was changed", () => {
    const message = formatScanFileResult({ outcome: "threat", fileName: "Tool.zip" });
    expect(message).toEqual({
      tone: "caution",
      text: "Defender found something known in Tool.zip. Nothing was changed.",
    });
  });

  it("says a scan that could not run was not a scan", () => {
    const message = formatScanFileResult({
      outcome: "unavailable",
      fileName: "Mod.wotwmod",
      reason: "Windows Defender scanner was not found on this PC.",
    });
    expect(message).toEqual({
      tone: "off",
      text: "Couldn't scan Mod.wotwmod. Windows Defender scanner was not found on this PC.",
    });
  });
});
