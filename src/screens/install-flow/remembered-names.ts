import { creatorLine } from "@/catalogue/creators";
import type { InstalledModsSnapshot } from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";

/** What a tool or an overlay was called while it was in the mods list, by id. */
export type RememberedNames = Readonly<Record<string, { title: string; creator: string }>>;

const KEY = "redline.extraNames";

export function loadRememberedNames(): RememberedNames {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "{}");
    if (typeof value !== "object" || value === null) return {};
    return Object.fromEntries(
      Object.entries(value).filter(
        ([, name]) => typeof name?.title === "string" && typeof name?.creator === "string",
      ),
    );
  } catch {
    return {};
  }
}

export function saveRememberedNames(names: RememberedNames): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(names));
  } catch {
    // Without storage an unlisted add-on shows its id.
  }
}

/**
 * The names of the installed tools and overlays: the mods list's while they are in it, else the
 * last one known. The same object when nothing changed.
 */
export function updateRememberedNames(
  names: RememberedNames,
  snapshot: Pick<InstalledModsSnapshot, "tools" | "overlays">,
  listings: readonly CatalogueListing[],
): RememberedNames {
  const next: Record<string, { title: string; creator: string }> = {};
  for (const { id } of [...(snapshot.tools ?? []), ...(snapshot.overlays ?? [])]) {
    const listing = listings.find((entry) => entry.id === id);
    const name = listing ? { title: listing.title, creator: creatorLine(listing) } : names[id];
    if (name) next[id] = name;
  }
  return JSON.stringify(next) === JSON.stringify(names) ? names : next;
}
