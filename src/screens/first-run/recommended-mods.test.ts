import { describe, expect, it } from "vitest";
import type { CatalogueListing } from "@/catalogue/types";
import { resolveRecommendedMods } from "./recommended-mods";

function makeListing(overrides: Partial<CatalogueListing>): CatalogueListing {
  return {
    id: "creator.mod",
    kind: "mod",
    category: "gameplay",
    title: "Test Mod",
    creator: "Creator",
    description: "Description",
    coOwners: [],
    screenshots: [],
    parts: [],
    addons: [],
    donationLink: null,
    brokenForBuilds: [],
    versions: [],
    ...overrides,
  };
}

describe("resolveRecommendedMods", () => {
  it("returns clean fallback entries when listings are empty", () => {
    const items = resolveRecommendedMods([]);
    expect(items).toHaveLength(3);
    expect(items.map((item) => item.title)).toEqual([
      "Project 05 Revive",
      "Bird's Eye View",
      "Jeffy",
    ]);
    expect(items.every((item) => item.modId === null)).toBe(true);
    expect(items.every((item) => item.tagline.length > 0)).toBe(true);
  });

  it("matches recommended mods by id and title fallback", () => {
    const listings = [
      makeListing({
        id: "legacy05.module3-active-26369083",
        title: "Project 05 Revive",
        creator: "Joshua",
        screenshots: ["https://files.wotwmods.download/05.png"],
      }),
      makeListing({
        id: "kybercrow.birds-eye-view",
        title: "Bird's Eye View",
        creator: "Kybercrow",
      }),
      makeListing({
        id: "someone.jeffy-pack",
        title: "Jeffy",
        creator: "Someone",
      }),
    ];

    const items = resolveRecommendedMods(listings);
    expect(items.map((item) => item.modId)).toEqual([
      "legacy05.module3-active-26369083",
      "kybercrow.birds-eye-view",
      "someone.jeffy-pack",
    ]);
    expect(items[0].screenshot).toBe("https://files.wotwmods.download/05.png");
    expect(items[1].creator).toBe("Kybercrow");
  });
});
