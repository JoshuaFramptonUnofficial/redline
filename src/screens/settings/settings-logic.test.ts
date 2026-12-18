import { describe, expect, it } from "vitest";
import type { CacheStatus } from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { isUiScaleSetting } from "@/lib/ui-scale";
import {
  cacheGaugePercent,
  describeLauncherUpdate,
  isPackagedUpdateReason,
  isStartPage,
  listModOverrides,
  PACKAGED_UPDATE_TEXT,
  UI_SCALE_OPTIONS,
} from "./settings-logic";

const GIB = 1024 ** 3;

function cache(totalBytes: number): CacheStatus {
  return {
    available: true,
    totalBytes,
    reclaimableBytes: 0,
    entryCount: 1,
    reclaimableCount: 0,
    thresholdBytes: 10 * GIB,
    overThreshold: totalBytes > 10 * GIB,
  };
}

describe("cacheGaugePercent", () => {
  it("scales against the 10 GB line and stops at 100", () => {
    expect(cacheGaugePercent(cache(0))).toBe(0);
    expect(cacheGaugePercent(cache(2.5 * GIB))).toBe(25);
    expect(cacheGaugePercent(cache(30 * GIB))).toBe(100);
  });
});

describe("describeLauncherUpdate", () => {
  it("says what the check found", () => {
    expect(describeLauncherUpdate(null, "0.2.0")).toBe("Redline 0.2.0.");
    expect(describeLauncherUpdate({ state: "upToDate" }, "0.2.0")).toContain("No updates at this time");
    expect(describeLauncherUpdate({ state: "unavailable", reason: "x" }, "0.2.0")).toContain(
      "No updates at this time",
    );
    expect(
      describeLauncherUpdate(
        { state: "available", version: "0.3.0", notes: "", required: false, downloaded: true },
        "0.2.0",
      ),
    ).toContain("Restart to install");
  });
});

describe("listModOverrides", () => {
  it("lists Always and Never mods by title and falls back to the id", () => {
    const listings = [{ id: "b.mod", title: "Beta" }] as CatalogueListing[];
    const entries = listModOverrides(
      {
        autoUpdateEnabled: false,
        saveVersionWarning: false,
        perModOverrides: { "b.mod": true, "a.local": false },
      },
      listings,
    );
    expect(entries).toEqual([
      { id: "a.local", title: "a.local", mode: "never" },
      { id: "b.mod", title: "Beta", mode: "always" },
    ]);
  });
});

describe("isStartPage", () => {
  it("accepts the three start pages only", () => {
    expect(isStartPage("my-mods")).toBe(true);
    expect(isStartPage("reports")).toBe(false);
  });
});

describe("UI_SCALE_OPTIONS", () => {
  it("lists Auto first, then the seven fixed sizes in order", () => {
    expect(UI_SCALE_OPTIONS.map((option) => option.id)).toEqual([
      "auto",
      "90",
      "100",
      "110",
      "125",
      "150",
      "175",
      "200",
    ]);
    expect(UI_SCALE_OPTIONS.map((option) => option.label)).toEqual([
      "Auto",
      "90%",
      "100%",
      "110%",
      "125%",
      "150%",
      "175%",
      "200%",
    ]);
  });

  it("holds only values the saved settings accept", () => {
    for (const option of UI_SCALE_OPTIONS) expect(isUiScaleSetting(option.id)).toBe(true);
  });
});

describe("an update for a packaged install", () => {
  const available = {
    state: "available",
    version: "1.2.0",
    notes: "",
    required: false,
    downloaded: false,
  } as const;

  it("reads the Rust updater's refusal as a packaged install", () => {
    expect(
      isPackagedUpdateReason(
        "This copy of Redline came from a package manager or Flatpak, so it cannot update itself. Update it the way you installed it.",
      ),
    ).toBe(true);
    expect(isPackagedUpdateReason("The download failed.")).toBe(false);
  });

  it("is information, not an error", () => {
    expect(PACKAGED_UPDATE_TEXT).toBe("A new version is out. Update it the way you installed Redline.");
    expect(describeLauncherUpdate(available, "1.1.0", true)).toBe(PACKAGED_UPDATE_TEXT);
    expect(describeLauncherUpdate(available, "1.1.0")).toBe("Redline 1.2.0 is available.");
  });
});
