import type { CatalogueListing } from "@/catalogue/types";

export interface RecommendedModEntry {
  readonly key: string;
  readonly title: string;
  readonly tagline: string;
  readonly creator: string | null;
  readonly modId: string | null;
  readonly screenshot: string | null;
}

interface RecommendedModSpec {
  readonly key: string;
  readonly fallbackTitle: string;
  readonly fallbackTagline: string;
  readonly matches: (listing: CatalogueListing) => boolean;
}

const RECOMMENDED_SPECS: readonly RecommendedModSpec[] = [
  {
    key: "project-05-revive",
    fallbackTitle: "Project 05 Revive",
    fallbackTagline: "The 2005 movie tripod, with its own sounds and effects",
    matches: (listing) =>
      listing.id === "legacy05.module3-active-26369083" ||
      listing.title.toLowerCase().includes("05 revive"),
  },
  {
    key: "birds-eye-view",
    fallbackTitle: "Bird's Eye View",
    fallbackTagline: "ReShade looks for the invasion, like old VHS tape or an alien visor",
    matches: (listing) =>
      listing.id === "kybercrow.birds-eye-view" ||
      listing.title.toLowerCase().includes("bird's eye view"),
  },
  {
    key: "jeffy",
    fallbackTitle: "Jeffy",
    fallbackTagline: "A Jeff Wayne-inspired tripod with its own walk, sounds and heat rays",
    matches: (listing) =>
      listing.id.toLowerCase().includes("jeffy") ||
      listing.title.trim().toLowerCase() === "jeffy",
  },
];

export function resolveRecommendedMods(
  listings: readonly CatalogueListing[],
): RecommendedModEntry[] {
  return RECOMMENDED_SPECS.map((spec) => {
    const matched = listings.find(spec.matches) ?? null;
    return {
      key: spec.key,
      title: matched ? matched.title : spec.fallbackTitle,
      tagline: spec.fallbackTagline,
      creator: matched ? matched.creator : null,
      modId: matched ? matched.id : null,
      screenshot: matched?.screenshots[0] ?? null,
    };
  });
}
