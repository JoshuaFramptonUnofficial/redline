import type { CatalogueListing } from "@/catalogue/types";

const SITE = "https://wotwmods.download/mods";

/**
 * Pages of the website that have a folder name of their own (`data/mods/*.json` in the site's
 * repository, by `redlineId`). Every other mod's folder follows from its id.
 */
const OWN_FOLDERS: Readonly<Record<string, string | null>> = {
  "kybercrow.birds-eye-view": "birds-eye-view",
  "legacy05.module3-active-26369083": "project-05-revive",
  // Kept off the website.
  "ztmy-s.correa-tripod-1906": null,
  "slythixx.military-expansion-pack": "military-expansion-pack",
  "ztmy-s.jeffy-native": "jeffy",
  "ztmy-s.war-machine-1953-pack": "war-machine-1953",
};

/** The mod's page on the website; null when it has none, as a part that only comes with its pack. */
export function modPageLink(listing: Pick<CatalogueListing, "id" | "packOnly">): string | null {
  const own = OWN_FOLDERS[listing.id];
  if (listing.packOnly || own === null) return null;
  const fromId = listing.id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${SITE}/${own ?? (fromId || "mod")}/`;
}
