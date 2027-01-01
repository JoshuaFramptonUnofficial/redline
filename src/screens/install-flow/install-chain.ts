import { creatorLine } from "@/catalogue/creators";
import type { InstalledModInfo, InstalledModsSnapshot } from "@/bridge/types";
import type { InstalledPresence, RequiredDependencyPlan } from "@/catalogue/dependencies";
import {
  buildHashIndex,
  resolveInstalledMod,
  type InstalledItem,
  type InstalledLookup,
} from "@/catalogue/installed-match";
import type { CatalogueListing } from "@/catalogue/types";
import type { RememberedNames } from "./remembered-names";

/** What a step installs: a `.wotwmod` mod, a multi-part pack, a standalone tool, or an overlay. */
export type ChainKind = "mod" | "pack" | "tool" | "overlay";

export interface ChainStep {
  listingId: string;
  kind: ChainKind;
  /** Null takes the newest version that works on the player's game. */
  version: string | null;
  /** Switch it on once installed (a required dependency). Overlays install off otherwise. */
  enable: boolean;
  /** Pack steps only: the selected part IDs to install. */
  partIds?: string[];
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
  if (listing.kind === "pack") return "pack";
  return "mod";
}

/**
 * Install `listing` after installing and enabling what it requires. `extras` are recommended
 * only, so they come after it: when one of them fails, the listing is already there.
 */
export function buildInstallChain(
  listing: CatalogueListing,
  version: string | null,
  plan: RequiredDependencyPlan,
  extras?: RequiredDependencyPlan | null,
): InstallChain {
  const needed = new Set([...plan.toInstall, ...plan.toEnable].map((item) => item.id));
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
      ...(extras?.toInstall ?? [])
        .filter((item) => !needed.has(item.id))
        .map((item) => ({
          listingId: item.id,
          kind: chainKindOf(item),
          version: null,
          enable: true,
        })),
    ],
    enableIds: [
      ...plan.toEnable,
      ...(extras?.toEnable ?? []).filter((item) => !needed.has(item.id)),
    ].map((dependency) => ({
      id: dependency.id,
      kind: chainKindOf(dependency),
    })),
  };
}

/** Add what is recommended to `listing`, which is on this PC already. */
export function buildExtrasChain(
  listing: Pick<CatalogueListing, "id">,
  extras: RequiredDependencyPlan,
): InstallChain {
  return {
    mainId: listing.id,
    steps: extras.toInstall.map((item) => ({
      listingId: item.id,
      kind: chainKindOf(item),
      version: null,
      enable: true,
    })),
    enableIds: extras.toEnable.map((item) => ({ id: item.id, kind: chainKindOf(item) })),
  };
}

/** Install a pack's selected parts after installing and enabling its required dependencies. */
export function buildPackInstallChain(
  pack: CatalogueListing,
  partIds: readonly string[],
  plan: RequiredDependencyPlan,
): InstallChain {
  return {
    mainId: pack.id,
    steps: [
      ...plan.toInstall.map((dependency) => ({
        listingId: dependency.id,
        kind: chainKindOf(dependency),
        version: null,
        enable: true,
      })),
      {
        listingId: pack.id,
        kind: "pack",
        version: null,
        enable: false,
        partIds: [...partIds],
      },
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

/** Two overlays that need the same file: `title` is wanted, `otherTitle` is on. */
export function describeClash(title: string, otherTitle: string): string {
  return `${title} and ${otherTitle} can't both be on.`;
}

export interface DefenderHeadsUpContext {
  listings?: readonly CatalogueListing[];
  snapshot?: InstalledModsSnapshot | null;
}

function stepNeedsDefenderHeadsUp(
  step: ChainStep,
  listings: readonly CatalogueListing[],
  snapshot: InstalledModsSnapshot | null | undefined,
): boolean {
  if (step.kind !== "tool" && step.kind !== "overlay") return false;
  if (step.kind === "tool") {
    if (snapshot?.tools?.some((tool) => tool.id === step.listingId)) return false;
  } else {
    if (snapshot?.overlays?.some((overlay) => overlay.id === step.listingId)) return false;
  }
  const listing = listings.find((entry) => entry.id === step.listingId);
  if (
    listing?.packOnly === true &&
    snapshot?.overlays?.some((overlay) => overlay.id === "openrh")
  ) {
    return false;
  }
  return true;
}

/**
 * Tools and overlays can use injection and trip antivirus, so fresh installs ask first.
 * Updates to an already-installed or excluded add-on, and hidden `packOnly` parts when `openrh`
 * is already installed on disk, skip the popup.
 */
export function chainNeedsDefenderHeadsUp(
  chain: InstallChain,
  context: DefenderHeadsUpContext = {},
): boolean {
  const listings = context.listings ?? [];
  return chain.steps.some((step) =>
    stepNeedsDefenderHeadsUp(step, listings, context.snapshot),
  );
}

/** What the heads-up names: every new tool or overlay in the chain that needs confirmation, with its creator. */
export function chainExtraItems(
  chain: InstallChain,
  listings: readonly CatalogueListing[],
  snapshot?: InstalledModsSnapshot | null,
): { id: string; title: string; creator: string; kind: "tool" | "overlay" }[] {
  const raw: {
    packOnly: boolean;
    item: { id: string; title: string; creator: string; kind: "tool" | "overlay" };
  }[] = [];
  for (const step of chain.steps) {
    if (step.kind !== "tool" && step.kind !== "overlay") continue;
    if (!stepNeedsDefenderHeadsUp(step, listings, snapshot)) continue;
    const listing = listings.find((entry) => entry.id === step.listingId);
    raw.push({
      packOnly: listing?.packOnly === true,
      item: {
        id: step.listingId,
        title: listing?.title ?? step.listingId,
        creator: listing ? creatorLine(listing) : "an unknown creator",
        kind: step.kind,
      },
    });
  }
  const visible = raw.some((entry) => !entry.packOnly)
    ? raw.filter((entry) => !entry.packOnly)
    : raw;
  return visible.map((entry) => entry.item);
}

/** What "Add exception" covers for these add-ons, in the words of the heads-up. */
export function describeExceptionFolders(
  items: readonly { title: string; kind: "tool" | "overlay" }[],
): string {
  const titles = items.map((item) => item.title).join(", ");
  const own =
    items.length === 1
      ? `Redline’s own folder for ${titles}, where it is downloaded and unpacked,`
      : `Redline’s own folders for ${titles}, where they are downloaded and unpacked,`;
  return items.some((item) => item.kind === "overlay")
    ? `${own} and your whole game folder out of Defender’s scans, including any overlay or mod you add there later.`
    : `${own} out of Defender’s scans.`;
}

/**
 * What is on this PC, as items. Each `.wotwmod` is recognised by the hash of its file against
 * every version in the catalogue (see `installed-match`); one that matches nothing is an unknown
 * mod, never linked to a listing. Tools and overlays are not in the mods list's `.wotwmod`
 * files: Redline installed them and holds its own record of each, so they are linked by that
 * record. The interface then folds them in as installed items: the same lookups, tiles and My
 * Mods entries work for every kind. A tool has no switch and counts as on.
 */
export function mergeInstalledItems(
  snapshot: InstalledModsSnapshot | null,
  listings: readonly CatalogueListing[],
  options: { catalogueLoading?: boolean; names?: RememberedNames } = {},
): InstalledItem[] {
  if (!snapshot) return [];
  const byId = new Map(listings.map((listing) => [listing.id, listing] as const));
  const index = buildHashIndex(listings);
  const merged: InstalledItem[] = snapshot.mods.map((mod) => {
    const item = resolveInstalledMod(mod, index);
    // Before the first catalogue has loaded nothing can be recognised yet, and saying
    // "unknown" would be wrong: the file is shown plainly, as if its hash were pending.
    return options.catalogueLoading && item.listingId === null
      ? { ...item, hashPending: true }
      : item;
  });
  for (const tool of snapshot.tools ?? []) {
    const listing = byId.get(tool.id) ?? options.names?.[tool.id];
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
      listingId: tool.id,
      matchedVersion: tool.version,
      pulled: null,
    });
  }
  for (const overlay of snapshot.overlays ?? []) {
    const listing = byId.get(overlay.id) ?? options.names?.[overlay.id];
    merged.push({
      id: overlay.id,
      displayName: listing?.title ?? overlay.id,
      version: overlay.version,
      author: listing?.creator ?? "",
      slot: "overlay",
      enabled: overlay.enabled,
      scanned: overlay.scanned,
      sizeBytes: overlay.sizeBytes,
      // The hash of the ZIP it was installed from: updates compare it with the catalogue's.
      sha256: overlay.sha256,
      isFolder: true,
      listingId: overlay.id,
      matchedVersion: overlay.version,
      pulled: null,
    });
  }
  return merged;
}

/**
 * The catalogue lookup of what is installed: only items recognised as a listing, by that
 * listing's id. An unknown mod is never in it, even when its file carries a listing's id.
 */
export function linkedItemsById(items: readonly InstalledItem[]): Map<string, InstalledItem> &
  InstalledLookup {
  const map = new Map<string, InstalledItem>();
  for (const item of items) {
    if (item.listingId !== null) map.set(item.listingId, item);
  }
  return Object.assign(map, { hashesPending: items.some((item) => item.hashPending === true) });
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
