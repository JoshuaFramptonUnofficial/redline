import { useMemo, useState } from "react";
import {
  Folder,
  FolderCheck,
  LayoutGrid,
  LayoutList,
  MessageSquarePlus,
  Pause,
  Play,
  RefreshCw,
  Link2,
  Search,
  X,
} from "lucide-react";
import type {
  GameFolderDetection,
  InstallProgressEvent,
  InstalledModsSnapshot,
  PausedDownloadInfo,
} from "@/bridge/types";
import type { InstalledItem } from "@/catalogue/installed-match";
import { listingLabels } from "@/catalogue/labels";
import type { CatalogueListing } from "@/catalogue/types";
import { CopyLine, EmptyState, NoticeBar, SectionTitle } from "@/parts/blocks";
import { LAUNCH_OPTIONS_SENTENCE } from "@/screens/first-run/linux-logic";
import {
  Button,
  IconButton,
  Segmented,
  TextField,
  type SegmentedOption,
} from "@/parts/controls";
import { Tile, TileGrid, TileList, TileRow } from "@/parts/tile";
import type { BrowseViewMode } from "@/screens/browse/catalogue-logic";
import { formatPausedSummary } from "@/screens/mod-page/format";
import {
  buildGameFolderFindings,
  buildInstalledModEntries,
  entryTileState,
  filterInstalledMods,
  LOCAL_MOD_PICTURE,
} from "./my-mods-logic";

/** The installed snapshot with its mods already recognised by file hash (see `mergeInstalledItems`). */
export type MyModsSnapshot = Omit<InstalledModsSnapshot, "mods"> & { mods: InstalledItem[] };

const VIEW_OPTIONS: SegmentedOption[] = [
  { id: "tiles", label: "", icon: LayoutGrid, ariaLabel: "Tiles view" },
  { id: "list", label: "", icon: LayoutList, ariaLabel: "List view" },
];

export interface MyModsPageProps {
  snapshot: MyModsSnapshot | null;
  listings: readonly CatalogueListing[];
  gameBuild: number | null;
  favourites: ReadonlySet<string>;
  installing: Readonly<Record<string, InstallProgressEvent>>;
  pausedDownloads?: Readonly<Record<string, PausedDownloadInfo>>;
  viewMode: BrowseViewMode;
  onViewModeChange: (mode: BrowseViewMode) => void;
  onToggleMod: (modId: string, enabled: boolean) => void;
  onTogglePack?: (packId: string, enabled: boolean) => void;
  onUpdateMod: (modId: string, version: string) => void;
  onResumeInstall?: (listingId: string, version?: string | null) => void;
  onCancelInstall?: (listingId: string) => void;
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
  /** Linux with an overlay installed: the Steam launch options line to copy. Never claimed as applied. */
  launchOptions?: string | null;
}

export function MyModsPage({
  snapshot,
  listings,
  gameBuild,
  favourites,
  installing,
  pausedDownloads,
  viewMode,
  onViewModeChange,
  onToggleMod,
  onTogglePack,
  onUpdateMod,
  onResumeInstall,
  onCancelInstall,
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
  launchOptions = null,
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
      installedPacks: snapshot.installedPacks,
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

  const pausedList = useMemo(() => {
    if (!pausedDownloads) return [];
    return Object.values(pausedDownloads).filter((item) => !installing[item.listingId]);
  }, [pausedDownloads, installing]);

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

      {snapshot.profileError && <NoticeBar>{snapshot.profileError}</NoticeBar>}

      {snapshot.duplicateIds.length > 0 && (
        <NoticeBar>
          Duplicate mods in both Mods folders: {snapshot.duplicateIds.join(", ")}
        </NoticeBar>
      )}

      {launchOptions ? (
        <div
          role="status"
          className="flex flex-col gap-3 rounded-lg border border-line bg-raised px-4 py-3"
        >
          <span className="text-body text-text">{LAUNCH_OPTIONS_SENTENCE}</span>
          <CopyLine label="Launch options" value={launchOptions} />
        </div>
      ) : null}

      {pausedList.length > 0 && (
        <section
          aria-label="Paused downloads"
          className="flex flex-col gap-3 rounded-lg border border-line bg-raised px-4 py-3"
        >
          <div className="flex items-center gap-2 text-body text-text">
            <Pause className="size-4 shrink-0 text-second" aria-hidden="true" />
            <h3>Paused downloads</h3>
          </div>
          <ul className="flex flex-col gap-2">
            {pausedList.map((paused) => {
              const listing = listings.find((item) => item.id === paused.listingId);
              const title = listing?.title ?? paused.listingId;
              return (
                <li
                  key={paused.listingId}
                  className="flex flex-wrap items-center justify-between gap-3"
                >
                  <button
                    type="button"
                    onClick={() => onOpenMod(paused.listingId)}
                    className="flex min-w-0 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 text-left hover:underline"
                  >
                    <span className="min-w-0 truncate text-body font-medium text-text">
                      {title}
                    </span>
                    <span className="numeral shrink-0 text-small text-second">
                      {formatPausedSummary(paused)}
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center gap-2">
                    {onResumeInstall && (
                      <Button
                        variant="primary"
                        icon={Play}
                        onClick={() => onResumeInstall(paused.listingId, paused.version)}
                      >
                        Resume
                      </Button>
                    )}
                    {onCancelInstall && (
                      <IconButton
                        icon={X}
                        label={`Cancel ${title} download`}
                        onClick={() => onCancelInstall(paused.listingId)}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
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
            const paused = pausedDownloads?.[entry.id] ?? null;
            return (
              <Tile
                key={entry.id}
                title={entry.title}
                creator={entry.creator}
                picture={entry.picture || LOCAL_MOD_PICTURE}
                version={entry.version || undefined}
                labels={listingLabels(entry.listing)}
                state={entryTileState(entry, snapshot.gameRunning)}
                pausedPercent={paused ? paused.percent : null}
                onResume={
                  paused && onResumeInstall
                    ? () => onResumeInstall(entry.id, paused.version)
                    : undefined
                }
                onOpen={() => onOpenMod(entry.openId)}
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
            const paused = pausedDownloads?.[entry.id] ?? null;
            return (
              <TileRow
                key={entry.id}
                title={entry.title}
                creator={entry.creator}
                picture={entry.picture || LOCAL_MOD_PICTURE}
                version={entry.version || undefined}
                labels={listingLabels(entry.listing)}
                state={entryTileState(entry, snapshot.gameRunning)}
                pausedPercent={paused ? paused.percent : null}
                onResume={
                  paused && onResumeInstall
                    ? () => onResumeInstall(entry.id, paused.version)
                    : undefined
                }
                onOpen={() => onOpenMod(entry.openId)}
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

      {folderFindings.others.length > 0 && (
        <details className="mt-auto border-t border-line pt-4 text-small text-second">
          <summary className="cursor-pointer select-none">
            Your game folder has files that Redline didn&rsquo;t install
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            <p>
              For example a mod you added by hand. They work as before; Redline just can&rsquo;t
              turn them off, update or remove them.
            </p>
            <ul className="flex list-disc flex-col gap-1 pl-5">
              {folderFindings.others.map((item) => (
                <li key={item.id}>{item.label}</li>
              ))}
            </ul>
          </div>
        </details>
      )}
    </div>
  );
}
