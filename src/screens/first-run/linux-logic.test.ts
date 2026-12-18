import { describe, expect, it } from "vitest";
import type { LinuxLayout } from "@/bridge/types";
import {
  applyPrefixPick,
  defenderNoticeText,
  describeLinuxLayout,
  describeLinuxSource,
  describePrefixPick,
  isLinuxLayout,
  showLaunchOptionsNotice,
} from "./linux-logic";

function layout(overrides: Partial<LinuxLayout> = {}): LinuxLayout {
  return {
    status: "found",
    gameFolder: "/games/wotw",
    source: "steam",
    build: 1,
    prefix: "/pfx",
    dataDir: "/pfx/data",
    windowsPath: "windows-style-path",
    launchOptions: "X %command%",
    ...overrides,
  };
}

describe("isLinuxLayout", () => {
  it("is true on every status but unsupported, and false for nothing yet", () => {
    expect(isLinuxLayout(null)).toBe(false);
    expect(isLinuxLayout(layout({ status: "unsupported" }))).toBe(false);
    for (const status of ["found", "neverRun", "noPrefix", "noGame"] as const) {
      expect(isLinuxLayout(layout({ status }))).toBe(true);
    }
  });
});

describe("describeLinuxLayout", () => {
  it("says what to do for each way of not being found, and nothing when found", () => {
    expect(describeLinuxLayout(layout({ status: "neverRun" }))).toBe(
      "Start the game once so it makes its folder, then check again.",
    );
    expect(describeLinuxLayout(layout({ status: "noPrefix" }))).toContain("Choose");
    expect(describeLinuxLayout(layout({ status: "noGame" }))).toContain("Choose");
    expect(describeLinuxLayout(layout())).toBeNull();
  });

  it("names the source", () => {
    expect(describeLinuxSource("steam")).toBe("Steam");
    expect(describeLinuxSource("manual")).toBe("Not from Steam");
    expect(describeLinuxSource(null)).toBeNull();
  });
});

describe("the Wine prefix picker", () => {
  it("says nothing after a cancel, and calmly why a folder is not a prefix", () => {
    expect(describePrefixPick({ outcome: "cancelled" })).toBeNull();
    expect(describePrefixPick({ outcome: "notAPrefix", folderDisplay: "/tmp" })).toContain(
      "isn't a Wine prefix",
    );
    expect(describePrefixPick({ outcome: "neverRun", prefix: "/p" })).toContain("hasn't run");
  });

  it("puts a found prefix into the layout, and keeps it for a cancel or a bad folder", () => {
    const before = layout({ status: "noPrefix", prefix: null, dataDir: null, windowsPath: null });
    const found = applyPrefixPick(before, {
      outcome: "found",
      prefix: "/p",
      dataDir: "/p/d",
      windowsPath: "windows-x",
    });
    expect(found).toMatchObject({ status: "found", prefix: "/p", dataDir: "/p/d", windowsPath: "windows-x" });
    expect(applyPrefixPick(before, { outcome: "cancelled" })).toBe(before);
    expect(applyPrefixPick(before, { outcome: "notAPrefix", folderDisplay: "/t" })).toBe(before);
    expect(applyPrefixPick(layout(), { outcome: "neverRun", prefix: "/q" })).toMatchObject({
      status: "neverRun",
      prefix: "/q",
      dataDir: null,
    });
  });
});

describe("the launch options notice", () => {
  it("shows on Linux with an installed overlay and a line to copy, never otherwise", () => {
    expect(showLaunchOptionsNotice(true, "X %command%", 1)).toBe(true);
    expect(showLaunchOptionsNotice(true, "X %command%", 0)).toBe(false);
    expect(showLaunchOptionsNotice(false, "X %command%", 2)).toBe(false);
    expect(showLaunchOptionsNotice(true, "", 2)).toBe(false);
  });
});

describe("defenderNoticeText", () => {
  it("keeps Rust's words on Windows and says no scanner on Linux", () => {
    const rust = "Windows Defender couldn't scan this file. Installed without a shield.";
    expect(defenderNoticeText(rust, false)).toBe(rust);
    const linux = defenderNoticeText(rust, true);
    expect(linux).toBe("No virus scanner is built in on Linux, so this mod wasn't scanned.");
    expect(linux).not.toContain("Windows");
  });
});
