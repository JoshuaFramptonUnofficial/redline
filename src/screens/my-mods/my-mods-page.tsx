import { useMemo, useState } from "react";
import {
  Folder,
  FolderCheck,
  LayoutGrid,
  LayoutList,
  MessageSquarePlus,
  RefreshCw,
  Link2,
  Search,
  TriangleAlert,
} from "lucide-react";
import type {
  GameFolderDetection,
  InstallProgressEvent,
  InstalledModsSnapshot,
} from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { EmptyState, SectionTitle } from "@/parts/blocks";
import {
  Button,
  IconButton,
  Segmented,
  TextField,
  type SegmentedOption,
} from "@/parts/controls";
import { Tile, TileGrid, TileList, TileRow } from "@/parts/tile";
import type { BrowseViewMode } from "@/screens/browse/catalogue-logic";
import {
  buildGameFolderFindings,
  buildInstalledModEntries,
  filterInstalledMods,
  LOCAL_MOD_PICTURE,
} from "./my-mods-logic";

const VIEW_OPTIONS: SegmentedOption[] = [
  { id: "tiles", label: "", icon: LayoutGrid, ariaLabel: "Tiles view" },
  { id: "list", label: "", icon: LayoutList, ariaLabel: "List view" },
];

export interface MyModsPageProps {
  snapshot: InstalledModsSnapshot | null;
  listings: readonly CatalogueListing[];
  gameBuild: number | null;
  favourites: ReadonlySet<string>;
  installing: Readonly<Record<string, InstallProgressEvent>>;
  viewMode: BrowseViewMode;
  onViewModeChange: (mode: BrowseViewMode) => void;
  onToggleMod: (modId: string, enabled: boolean) => void;
  onTogglePack?: (packId: string, enabled: boolean) => void;
  onUpdateMod: (modId: string, version: string) => void;
  onToggleFavourite: (modId: string, favourite: boolean) => void;
  onOpenMod: (modId: string) => void;
  onOpenModsFolder: () => void;
  onReportBug?: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  onBrowse: () => void;
  /** What a read-only look at the game folder found (overlays put there by hand), if run yet. */
  findings?: GameFolderDetection | null;
  /** The listing id being linked right now, if any. */
  linkingId?: string | null;
  /** One short line after a link did not go through. */
  linkMessage?: string | null;
  onLinkDetected?: (listingId: string) => void;
}

export function MyModsPage({
  snapshot,
  listings,
  gameBuild,
  favourites,
  installing,
  viewMode,
  onViewModeChange,
  onToggleMod,
  onTogglePack,
  onUpdateMod,
  onToggleFavourite,
  onOpenMod,
  onOpenModsFolder,
  onReportBug,
  onRefresh,
  refreshing = false,
  onBrowse,
  findings = null,
  linkingId = null,
  linkMessage = null,
  onLinkDetected,
}: MyModsPageProps) {
  const [search, setSearch] = useState("");

  const entries = useMemo(() => {
    if (!snapshot) return [];
    return buildInstalledModEntries({
      mods: snapshot.mods,
      listings,
      gameBuild,
      favourites,
      installing,
      duplicateIds: snapshot.duplicateIds,
    });
  }, [snapshot, listings, gameBuild, favourites, installing]);

  const filteredEntries = useMemo(
    () => filterInstalledMods(entries, search),
    [entries, search],
  );

  const folderFindings = useMemo(
    () =>
      buildGameFolderFindings(
        findings,
        listings,
        new Set([
          ...(snapshot?.overlays ?? []).map((overlay) => overlay.id),
          ...(snapshot?.mods ?? []).map((mod) => mod.id),
        ]),
      ),
    [findings, listings, snapshot],
  );

  if (snapshot === null) {
    return <div className="min-h-full" aria-busy="true" />;
  }

  return (
    <div className="flex min-h-full flex-col gap-5 pb-16">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <SectionTitle>My Mods</SectionTitle>

        <div className="flex flex-wrap items-center gap-3">
          <TextField
            value={search}
            onChange={setSearch}
            leadingIcon={Search}
            placeholder="Search mods"
            aria-label="Search mods"
            className="w-[220px] sm:w-[260px]"
          />

          {onRefresh && (
            <IconButton
              icon={RefreshCw}
              label="Refresh mods"
              onClick={onRefresh}
              disabled={refreshing}
              className={refreshing ? "[&_svg]:animate-spin" : undefined}
            />
          )}

          {onReportBug && (
            <IconButton
              icon={MessageSquarePlus}
              label="Report a bug"
              onClick={onReportBug}
            />
          )}

          <IconButton
            icon={Folder}
            label="Mods folder"
            onClick={onOpenModsFolder}
          />

          <Segmented
            label="View"
            options={VIEW_OPTIONS}
            value={viewMode}
            onChange={(id) => {
              if (id === "tiles" || id === "list") onViewModeChange(id);
            }}
          />
        </div>
      </div>

      {snapshot.profileError && (
        <div
          role="alert"
          className="flex items-center gap-2.5 rounded-lg border border-line bg-raised px-4 py-2.5 text-body text-text"
        >
          <TriangleAlert
            className="size-4 shrink-0 text-amber"
            aria-hidden="true"
          />
          <span>{snapshot.profileError}</span>
        </div>
      )}

      {snapshot.duplicateIds.length > 0 && (
        <div
          role="alert"
          className="flex items-center gap-2.5 rounded-lg border border-line bg-raised px-4 py-2.5 text-body text-text"
        >
          <TriangleAlert
            className="size-4 shrink-0 text-amber"
            aria-hidden="true"
          />
          <span>
            Duplicate mods in both Mods folders:{" "}
            {snapshot.duplicateIds.join(", ")}
          </span>
        </div>
      )}

      {folderFindings.matches.length > 0 && (
        <section
          aria-label="Found in your game folder"
          className="flex flex-col gap-3 rounded-lg border border-line bg-raised px-4 py-3"
        >
          <h3 className="text-body text-text">Found in your game folder</h3>
          <ul className="flex flex-col gap-2">
            {folderFindings.matches.map((found) => (
              <li
                key={found.listingId}
                className="flex flex-wrap items-center justify-between gap-3"
              >
                <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="min-w-0 truncate text-body text-text">{found.title}</span>
                  <span className="shrink-0 text-small text-second">{found.creator}</span>
                  <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-line px-2 py-0.5 text-small text-second">
                    <FolderCheck className="size-3.5" aria-hidden="true" />
                    In your game folder
                  </span>
                </span>
                <Button
                  variant="plain"
                  icon={Link2}
                  disabled={snapshot.gameRunning || linkingId !== null || !onLinkDetected}
                  onClick={() => onLinkDetected?.(found.listingId)}
                >
                  {linkingId === found.listingId ? "Linking" : "Link to Redline"}
                </Button>
              </li>
            ))}
          </ul>
          <p className="text-small text-second">
            {snapshot.gameRunning
              ? "Close the game to link these."
              : "Linking lets you turn these off, update or remove them here. Redline keeps a copy and leaves your files as they are."}
          </p>
          {linkMessage && (
            <p role="alert" className="text-small text-text">
              {linkMessage}
            </p>
          )}
        </section>
      )}

      {folderFindings.others.length > 0 && (
        <section aria-label="Other files" className="flex flex-col gap-1.5">
          <h3 className="text-small text-second">Other files in your game folder</h3>
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            {folderFindings.others.map((item) => (
              <li key={item.id} className="text-small text-second">
                {item.label}
              </li>
            ))}
          </ul>
        </section>
      )}

      {entries.length === 0 ? (
        <EmptyState
          title="No mods yet"
          action={{ label: "Browse", onClick: onBrowse }}
        />
      ) : filteredEntries.length === 0 ? (
        <EmptyState
          title="No mods match"
          action={{ label: "Clear search", onClick: () => setSearch("") }}
        />
      ) : viewMode === "tiles" ? (
        <TileGrid>
          {filteredEntries.map((entry) => {
            const recommended = entry.recommendedVersion;
            return (
              <Tile
                key={entry.id}
                title={entry.title}
                creator={entry.creator}
                picture={entry.picture || LOCAL_MOD_PICTURE}
                version={entry.version || undefined}
                state={{
                  installed: true,
                  on: entry.enabled,
                  kind: entry.kind,
                  update: entry.updateWaiting,
                  marked: entry.marked,
                  needsNewerGame: entry.needsNewerGame,
                  installing: entry.installingPercent,
                  favourite: entry.favourite,
                  scanned: entry.scanned,
                  gameRunning: snapshot.gameRunning,
                }}
                onOpen={() => onOpenMod(entry.id)}
                onToggle={(next) =>
                  entry.isPack && onTogglePack
                    ? onTogglePack(entry.id, next)
                    : onToggleMod(entry.id, next)
                }
                onUpdate={
                  entry.updateWaiting && recommended
                    ? () => onUpdateMod(entry.id, recommended)
                    : undefined
                }
                onFavourite={(next) => onToggleFavourite(entry.id, next)}
              />
            );
          })}
        </TileGrid>
      ) : (
        <TileList>
          {filteredEntries.map((entry) => {
            const recommended = entry.recommendedVersion;
            return (
              <TileRow
                key={entry.id}
                title={entry.title}
                creator={entry.creator}
                picture={entry.picture || LOCAL_MOD_PICTURE}
                version={entry.version || undefined}
                state={{
                  installed: true,
                  on: entry.enabled,
                  kind: entry.kind,
                  update: entry.updateWaiting,
                  marked: entry.marked,
                  needsNewerGame: entry.needsNewerGame,
                  installing: entry.installingPercent,
                  favourite: entry.favourite,
                  scanned: entry.scanned,
                  gameRunning: snapshot.gameRunning,
                }}
                onOpen={() => onOpenMod(entry.id)}
                onToggle={(next) =>
                  entry.isPack && onTogglePack
                    ? onTogglePack(entry.id, next)
                    : onToggleMod(entry.id, next)
                }
                onUpdate={
                  entry.updateWaiting && recommended
                    ? () => onUpdateMod(entry.id, recommended)
                    : undefined
                }
                onFavourite={(next) => onToggleFavourite(entry.id, next)}
              />
            );
          })}
        </TileList>
      )}
    </div>
  );
}
