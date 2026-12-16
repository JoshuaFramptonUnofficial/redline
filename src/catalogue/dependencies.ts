import type { CatalogueListing } from "./types";

/** What the dialogs need of one installed listing: whether it is on this PC and whether it is switched on. */
export interface InstalledPresence {
  installed: boolean;
  enabled: boolean;
}

export type InstalledLookup = (listingId: string) => InstalledPresence;

export interface RequiredDependencyPlan {
  /** Dependencies to install first, in install order (a dependency always precedes its dependents). */
  toInstall: CatalogueListing[];
  /** Installed but switched off; to be enabled together with the listing. */
  toEnable: CatalogueListing[];
  /** Required ids the catalogue does not list (hidden or removed): the install must stop. */
  missingFromCatalogue: string[];
  /**
   * Required dependencies that are not installed and are installed only through a pack
   * (`packOnly`): they are never installed on their own, so the install must stop.
   */
  onlyInPacks: CatalogueListing[];
}

/**
 * Walks the required dependencies of `listingId` depth first (cycle-safe) and returns what is
 * missing or off, dependencies before dependents. Recommended (non-required) ones are ignored.
 */
export function planRequiredDependencies(
  listingId: string,
  listings: readonly CatalogueListing[],
  lookup: InstalledLookup,
): RequiredDependencyPlan {
  const byId = new Map(listings.map((listing) => [listing.id, listing] as const));
  const plan: RequiredDependencyPlan = {
    toInstall: [],
    toEnable: [],
    missingFromCatalogue: [],
    onlyInPacks: [],
  };
  const visited = new Set<string>([listingId]);

  const visit = (id: string): void => {
    const listing = byId.get(id);
    if (!listing) return;
    for (const dependency of listing.dependencies ?? []) {
      if (!dependency.required || visited.has(dependency.listingId)) continue;
      visited.add(dependency.listingId);
      const target = byId.get(dependency.listingId);
      if (!target) {
        plan.missingFromCatalogue.push(dependency.listingId);
        continue;
      }
      // Its own requirements come first.
      visit(target.id);
      const presence = lookup(target.id);
      if (!presence.installed) {
        if (target.packOnly) plan.onlyInPacks.push(target);
        else plan.toInstall.push(target);
      } else if (!presence.enabled && target.kind !== "tool") plan.toEnable.push(target);
    }
  };

  visit(listingId);
  return plan;
}

/**
 * Installed listings that require `listingId` (directly or through a chain), so disabling or removing it
 * can warn about every one. Only dependents that are installed count; with `onlyEnabled` the off ones
 * are skipped (disabling a dependency only breaks what is switched on).
 */
export function findDependentsOf(
  listingId: string,
  listings: readonly CatalogueListing[],
  lookup: InstalledLookup,
  options: { onlyEnabled?: boolean } = {},
): CatalogueListing[] {
  const found = new Map<string, CatalogueListing>();
  const queue = [listingId];
  const seen = new Set<string>([listingId]);

  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const listing of listings) {
      if (seen.has(listing.id)) continue;
      const needsCurrent = (listing.dependencies ?? []).some(
        (dependency) => dependency.required && dependency.listingId === current,
      );
      if (!needsCurrent) continue;
      seen.add(listing.id);
      queue.push(listing.id);
      const presence = lookup(listing.id);
      if (!presence.installed) continue;
      if (options.onlyEnabled && !presence.enabled) continue;
      found.set(listing.id, listing);
    }
  }

  return [...found.values()];
}
