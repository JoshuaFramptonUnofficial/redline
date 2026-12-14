import { useMemo, useState } from "react";
import {
  Folder,
  LayoutGrid,
  LayoutList,
  MessageSquarePlus,
  RefreshCw,
  Search,
  TriangleAlert,
} from "lucide-react";
import type {
  InstallProgressEvent,
  InstalledModsSnapshot,
} from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { EmptyState, SectionTitle } from "@/parts/blocks";
import {
  IconButton,
  Segmented,
  TextField,
  type SegmentedOption,
} from "@/parts/controls";
import { Tile, TileGrid, TileList, TileRow } from "@/parts/tile";
import type { BrowseViewMode } from "@/screens/browse/catalogue-logic";
import {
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
