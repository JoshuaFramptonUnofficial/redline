import { describe, expect, it } from "vitest";
import { modPageLink } from "./mod-link";

describe("modPageLink", () => {
  it("names the website's page of a mod", () => {
    expect(modPageLink({ id: "ztmy-s.05-cyan-hud.core" })).toBe(
      "https://wotwmods.download/mods/ztmy-s-05-cyan-hud-core/",
    );
    expect(modPageLink({ id: "legacy05.module3-active-26369083" })).toBe(
      "https://wotwmods.download/mods/project-05-revive/",
    );
  });

  it("has none for a part of a pack or a mod the website leaves out", () => {
    expect(modPageLink({ id: "a.part", packOnly: true })).toBeNull();
    expect(modPageLink({ id: "ztmy-s.correa-tripod-1906" })).toBeNull();
  });
});
