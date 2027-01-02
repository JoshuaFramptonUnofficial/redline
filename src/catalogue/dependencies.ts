import { isHiddenPart } from "./hidden-parts";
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
  /** Required ids that are neither listed nor on this PC: the install must stop. */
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
        // One that left the list but is on this PC still does its work.
        if (!lookup(dependency.listingId).installed) {
          plan.missingFromCatalogue.push(dependency.listingId);
        }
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
 * What makes `listingId` better but is not needed: its recommended dependencies that are, or
 * need, the listing `withId` (OpenRH), each with everything it requires, in install order. Null
 * when there is nothing to offer. One that can't be installed whole is left out: an offer must
 * never end in "this is missing".
 */
export function planRecommendedWith(
  listingId: string,
  withId: string,
  listings: readonly CatalogueListing[],
  lookup: InstalledLookup,
): RequiredDependencyPlan | null {
  const byId = new Map(listings.map((listing) => [listing.id, listing] as const));
  const toInstall = new Map<string, CatalogueListing>();
  const toEnable = new Map<string, CatalogueListing>();
  const nothing: InstalledLookup = () => ({ installed: false, enabled: false });

  for (const dependency of byId.get(listingId)?.dependencies ?? []) {
    const target = byId.get(dependency.listingId);
    if (dependency.required || !target || target.id === listingId) continue;
    // A pack's part is never installed alone; a hidden part of this mod is what it is all about.
    if (target.packOnly && !isHiddenPart(target)) continue;
    const whole = planRequiredDependencies(target.id, listings, nothing).toInstall;
    if (target.id !== withId && !whole.some((item) => item.id === withId)) continue;

    const plan = planRequiredDependencies(target.id, listings, lookup);
    if (plan.missingFromCatalogue.length > 0 || plan.onlyInPacks.length > 0) continue;
    for (const item of plan.toInstall) toInstall.set(item.id, item);
    for (const item of plan.toEnable) toEnable.set(item.id, item);
    const presence = lookup(target.id);
    if (!presence.installed) toInstall.set(target.id, target);
    else if (!presence.enabled && target.kind !== "tool") toEnable.set(target.id, target);
  }

  // The listing itself is what the player asks for, never part of the offer.
  toInstall.delete(listingId);
  toEnable.delete(listingId);
  if (toInstall.size === 0 && toEnable.size === 0) return null;
  return {
    toInstall: [...toInstall.values()],
    toEnable: [...toEnable.values()],
    missingFromCatalogue: [],
    onlyInPacks: [],
  };
}

/**
 * Plans required dependencies for installing a pack and its `selectedPartIds`. Walks required
 * dependencies of BOTH the pack itself and every selected part depth-first (cycle-safe,
 * dependencies before dependents). Any dependency that is the pack itself or already among
 * `selectedPartIds` is treated as covered by this pack install (its own external requirements
 * are still visited, and it is never flagged as missing or `onlyInPacks`).
 */
export function planPackRequiredDependencies(
  packId: string,
  selectedPartIds: readonly string[],
  listings: readonly CatalogueListing[],
  lookup: InstalledLookup,
): RequiredDependencyPlan {
  const byId = new Map(listings.map((listing) => [listing.id, listing] as const));
  const included = new Set<string>([packId, ...selectedPartIds]);
  const plan: RequiredDependencyPlan = {
    toInstall: [],
    toEnable: [],
    missingFromCatalogue: [],
    onlyInPacks: [],
  };
  const visited = new Set<string>();

  const visitDependencies = (id: string): void => {
    const listing = byId.get(id);
    if (!listing) return;
    for (const dependency of listing.dependencies ?? []) {
      if (!dependency.required || visited.has(dependency.listingId)) continue;
      visited.add(dependency.listingId);
      if (included.has(dependency.listingId)) {
        visitDependencies(dependency.listingId);
        continue;
      }
      const target = byId.get(dependency.listingId);
      if (!target) {
        // One that left the list but is on this PC still does its work.
        if (!lookup(dependency.listingId).installed) {
          plan.missingFromCatalogue.push(dependency.listingId);
        }
        continue;
      }
      visitDependencies(target.id);
      const presence = lookup(target.id);
      if (!presence.installed) {
        if (target.packOnly) plan.onlyInPacks.push(target);
        else plan.toInstall.push(target);
      } else if (!presence.enabled && target.kind !== "tool") {
        plan.toEnable.push(target);
      }
    }
  };

  for (const rootId of [packId, ...selectedPartIds]) {
    if (visited.has(rootId)) continue;
    visited.add(rootId);
    visitDependencies(rootId);
  }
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

/**
 * Switches off `dependents` (as `findDependentsOf` gives them: nearest first) and then `listingId`
 * itself, and stops at the first one that stays on: what it needs must then stay on too. Returns
 * the id that stayed on, or null when all are off.
 */
export async function switchOffWithDependents(
  listingId: string,
  dependents: readonly CatalogueListing[],
  switchOff: (id: string) => Promise<boolean>,
): Promise<string | null> {
  for (const id of [...dependents.map((item) => item.id).reverse(), listingId]) {
    if (!(await switchOff(id))) return id;
  }
  return null;
}
