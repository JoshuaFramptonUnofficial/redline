import { describe, expect, it } from "vitest";
import { planRecommendedWith } from "./dependencies";
import { hiddenPartsLeftBehind, hiddenPartsOf, isCoveredHiddenPart } from "./hidden-parts";
import type { CatalogueListing } from "./types";

const make = (over: Partial<CatalogueListing>): CatalogueListing => ({
  id: "x", kind: "mod", category: "tripod", title: "X", creator: "Test", coOwners: [],
  description: "", screenshots: [], parts: [], dependencies: [], addons: [], donationLink: null,
  brokenForBuilds: [], versions: [], ...over,
});
const openrh = make({ id: "openrh", kind: "overlay" });
const part = make({
  id: "revive.part", kind: "overlay", packOnly: true,
  dependencies: [{ listingId: "openrh", required: true }],
});
const mod = make({ id: "revive", dependencies: [{ listingId: "revive.part", required: false }] });
const packPart = make({ id: "skin", packOnly: true });
const all = [mod, part, openrh, packPart];
const having = (on: string[], off: string[] = []) => (id: string) => ({
  installed: on.includes(id) || off.includes(id),
  enabled: on.includes(id),
});
const ids = (plan: ReturnType<typeof planRecommendedWith>) =>
  plan && [plan.toInstall.map((item) => item.id), plan.toEnable.map((item) => item.id)];

describe("the hidden part of a mod", () => {
  it("is an overlay only; a pack's part is not one", () => {
    expect(hiddenPartsOf(mod, all)).toEqual([part]);
    expect(hiddenPartsOf({ dependencies: [{ listingId: "skin", required: false }] }, all)).toEqual([]);
  });

  it("comes with OpenRH, alone when OpenRH is here, and not at all when all is here", () => {
    expect(ids(planRecommendedWith("revive", "openrh", all, having([])))).toEqual([
      ["openrh", "revive.part"], [],
    ]);
    expect(ids(planRecommendedWith("revive", "openrh", all, having(["openrh"])))).toEqual([
      ["revive.part"], [],
    ]);
    expect(ids(planRecommendedWith("revive", "openrh", all, having([], ["openrh"])))).toEqual([
      ["revive.part"], ["openrh"],
    ]);
    expect(planRecommendedWith("revive", "openrh", all, having(["openrh", "revive.part"]))).toBeNull();
  });

  it("has no row while its mod is here", () => {
    expect(isCoveredHiddenPart("revive.part", all, (id) => id === "revive")).toBe(true);
    expect(isCoveredHiddenPart("revive.part", all, () => false)).toBe(false);
    expect(isCoveredHiddenPart("openrh", all, () => true)).toBe(false);
  });

  it("goes with its mod, unless another mod here has it too", () => {
    const here = () => true;
    expect(hiddenPartsLeftBehind("revive", all, here)).toEqual(["revive.part"]);
    const other = make({ id: "other", dependencies: mod.dependencies });
    expect(hiddenPartsLeftBehind("revive", [...all, other], here)).toEqual([]);
    expect(hiddenPartsLeftBehind("revive", all, (id) => id !== "revive.part")).toEqual([]);
  });
});
