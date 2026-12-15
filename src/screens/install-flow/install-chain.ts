import type { InstalledModInfo, InstalledModsSnapshot } from "@/bridge/types";
import type { InstalledPresence, RequiredDependencyPlan } from "@/catalogue/dependencies";
import type { CatalogueListing } from "@/catalogue/types";

/** What a step installs: a `.wotwmod` mod, a standalone tool, or a game-folder overlay. */
export type ChainKind = "mod" | "tool" | "overlay";

export interface ChainStep {
  listingId: string;
  kind: ChainKind;
  /** Null takes the newest version that works on the player's game. */
  version: string | null;
  /** Switch it on once installed (a required dependency). Overlays install off otherwise. */
  enable: boolean;
}

export interface ChainEnable {
  id: string;
  kind: ChainKind;
}

/**
 * Required dependencies first, then the listing the player asked for, then whatever is installed
 * but off and has to be switched on with it. One Defender heads-up covers the whole chain.
 */
export interface InstallChain {
  mainId: string;
  steps: ChainStep[];
  enableIds: ChainEnable[];
}

export function chainKindOf(listing: Pick<CatalogueListing, "kind">): ChainKind {
  if (listing.kind === "tool") return "tool";
  if (listing.kind === "overlay") return "overlay";
  return "mod";
}

/** Install `listing` after installing and enabling what it requires. */
export function buildInstallChain(
  listing: CatalogueListing,
  version: string | null,
  plan: RequiredDependencyPlan,
): InstallChain {
  return {
    mainId: listing.id,
    steps: [
      ...plan.toInstall.map((dependency) => ({
        listingId: dependency.id,
        kind: chainKindOf(dependency),
        version: null,
        enable: true,
      })),
      { listingId: listing.id, kind: chainKindOf(listing), version, enable: false },
    ],
    enableIds: plan.toEnable.map((dependency) => ({
      id: dependency.id,
      kind: chainKindOf(dependency),
    })),
  };
}

/** Switch `listing` on after installing or switching on what it requires. */
export function buildEnableChain(
  listing: CatalogueListing,
  plan: RequiredDependencyPlan,
): InstallChain {
  return {
    mainId: listing.id,
    steps: plan.toInstall.map((dependency) => ({
      listingId: dependency.id,
      kind: chainKindOf(dependency),
      version: null,
      enable: true,
    })),
    enableIds: [
      ...plan.toEnable.map((dependency) => ({
        id: dependency.id,
        kind: chainKindOf(dependency),
      })),
      { id: listing.id, kind: chainKindOf(listing) },
    ],
  };
}

export function planHasWork(plan: RequiredDependencyPlan): boolean {
  return plan.toInstall.length > 0 || plan.toEnable.length > 0;
}

/** Tools and overlays can use injection and trip antivirus, so any of them asks first, every time. */
export function chainNeedsDefenderHeadsUp(chain: InstallChain): boolean {
  return chain.steps.some((step) => step.kind !== "mod");
}

/** What the heads-up names: every tool or overlay in the chain, with its creator. */
export function chainExtraItems(
  chain: InstallChain,
  listings: readonly CatalogueListing[],
): { id: string; title: string; creator: string; kind: "tool" | "overlay" }[] {
  const items: { id: string; title: string; creator: string; kind: "tool" | "overlay" }[] = [];
  for (const step of chain.steps) {
    if (step.kind === "mod") continue;
    const listing = listings.find((entry) => entry.id === step.listingId);
    items.push({
      id: step.listingId,
      title: listing?.title ?? step.listingId,
      creator: listing?.creator ?? "an unknown creator",
      kind: step.kind,
    });
  }
  return items;
}

/**
 * Tools and overlays are not in the mods list, so the interface folds them in as installed items:
 * the same lookups, tiles and My Mods entries then work for every kind. A tool has no switch and
 * counts as on.
 */
export function mergeInstalledItems(
  snapshot: InstalledModsSnapshot | null,
  listings: readonly CatalogueListing[],
): InstalledModInfo[] {
  if (!snapshot) return [];
  const byId = new Map(listings.map((listing) => [listing.id, listing] as const));
  const merged: InstalledModInfo[] = [...snapshot.mods];
  for (const tool of snapshot.tools ?? []) {
    const listing = byId.get(tool.id);
    merged.push({
      id: tool.id,
      displayName: listing?.title ?? tool.id,
      version: tool.version,
      author: listing?.creator ?? "",
      slot: "tool",
      enabled: true,
      scanned: tool.scanned,
      sizeBytes: tool.sizeBytes,
      isFolder: true,
    });
  }
  for (const overlay of snapshot.overlays ?? []) {
    const listing = byId.get(overlay.id);
    merged.push({
      id: overlay.id,
      displayName: listing?.title ?? overlay.id,
      version: overlay.version,
      author: listing?.creator ?? "",
      slot: "overlay",
      enabled: overlay.enabled,
      scanned: overlay.scanned,
      sizeBytes: overlay.sizeBytes,
      isFolder: true,
    });
  }
  return merged;
}

/** The dependency helpers' view of what is on this PC, from the merged installed items. */
export function presenceFrom(
  installedById: ReadonlyMap<string, InstalledModInfo>,
): (listingId: string) => InstalledPresence {
  return (listingId) => {
    const disk = installedById.get(listingId);
    return { installed: Boolean(disk), enabled: disk?.enabled ?? false };
  };
}
