import { describe, expect, it } from "vitest";
import type { InstalledModsSnapshot } from "@/bridge/types";
import type { CatalogueListing, ListingKind } from "@/catalogue/types";
import {
  buildEnableChain,
  buildInstallChain,
  chainExtraItems,
  chainNeedsDefenderHeadsUp,
  mergeInstalledItems,
  planHasWork,
  presenceFrom,
} from "./install-chain";

function listing(id: string, kind: ListingKind, title = id): CatalogueListing {
  return {
    id,
    kind,
    category: "script",
    title,
    creator: "Crow",
    description: "",
    coOwners: [],
    screenshots: [],
    parts: [],
    addons: [],
    donationLink: null,
    brokenForBuilds: [],
    versions: [],
  };
}

const reshade = listing("reshade", "overlay", "ReShade");
const bev = listing("bev", "overlay", "Bird's Eye View");
const helper = listing("helper", "mod");

describe("buildInstallChain", () => {
  it("installs required dependencies before the main listing and switches off ones on", () => {
    const chain = buildInstallChain(bev, "1.3.0", { toInstall: [reshade], toEnable: [helper], missingFromCatalogue: [] });
    expect(chain.steps).toEqual([
      { listingId: "reshade", kind: "overlay", version: null, enable: true },
      { listingId: "bev", kind: "overlay", version: "1.3.0", enable: false },
    ]);
    expect(chain.enableIds).toEqual([{ id: "helper", kind: "mod" }]);
  });
});

describe("buildEnableChain", () => {
  it("switches the main listing on last", () => {
    const chain = buildEnableChain(bev, { toInstall: [], toEnable: [reshade], missingFromCatalogue: [] });
    expect(chain.steps).toEqual([]);
    expect(chain.enableIds.map((item) => item.id)).toEqual(["reshade", "bev"]);
  });
});

describe("chain helpers", () => {
  it("asks the Defender question for any tool or overlay, and names each with its creator", () => {
    const chain = buildInstallChain(bev, null, { toInstall: [reshade], toEnable: [], missingFromCatalogue: [] });
    expect(chainNeedsDefenderHeadsUp(chain)).toBe(true);
    expect(chainExtraItems(chain, [reshade, bev]).map((item) => `${item.title}/${item.creator}`)).toEqual([
      "ReShade/Crow",
      "Bird's Eye View/Crow",
    ]);
    const plain = buildInstallChain(helper, null, { toInstall: [], toEnable: [], missingFromCatalogue: [] });
    expect(chainNeedsDefenderHeadsUp(plain)).toBe(false);
  });

  it("reports whether a plan has work", () => {
    expect(planHasWork({ toInstall: [], toEnable: [], missingFromCatalogue: [] })).toBe(false);
    expect(planHasWork({ toInstall: [], toEnable: [helper], missingFromCatalogue: [] })).toBe(true);
  });
});

describe("mergeInstalledItems", () => {
  const snapshot: InstalledModsSnapshot = {
    mods: [],
    gameRunning: false,
    profileError: null,
    duplicateIds: [],
    tools: [
      {
        id: "t1",
        version: "1.0.0",
        sizeBytes: 10,
        startFile: "t.exe",
        scanned: true,
        excludedDefender: false,
        installedAt: "2026-12-15T00:00:00Z",
      },
    ],
    overlays: [
      {
        id: "reshade",
        version: "6.9.0",
        sizeBytes: 20,
        enabled: false,
        scanned: false,
        excludedDefender: true,
        installedAt: "2026-12-15T00:00:00Z",
        fileCount: 3,
      },
    ],
  };

  it("lists tools as always on and overlays with their own switch", () => {
    const merged = mergeInstalledItems(snapshot, [reshade, listing("t1", "tool", "Tool One")]);
    expect(merged.map((item) => [item.id, item.enabled, item.displayName, item.slot])).toEqual([
      ["t1", true, "Tool One", "tool"],
      ["reshade", false, "ReShade", "overlay"],
    ]);
    const lookup = presenceFrom(new Map(merged.map((item) => [item.id, item] as const)));
    expect(lookup("reshade")).toEqual({ installed: true, enabled: false });
    expect(lookup("nope")).toEqual({ installed: false, enabled: false });
  });

  it("is empty before the first snapshot", () => {
    expect(mergeInstalledItems(null, [])).toEqual([]);
  });
});
