import { useEffect, useMemo, useState } from "react";
import { Folder, TriangleAlert } from "lucide-react";
import type {
  FolderPickResult,
  GameFolderValid,
  GameState,
  LinuxLayout,
  WinePrefixPickResult,
} from "@/bridge/types";
import type { GameBuild } from "@/catalogue/types";
import { cn } from "@/lib/utils";
import { NoticeBar } from "@/parts/blocks";
import { Button, Field, PathText, Select } from "@/parts/controls";
import { Wordmark } from "@/parts/frame";
import {
  findKnownBuild,
  formatBuildOption,
  formatShortDate,
  sortBuildsNewestFirst,
} from "./format-build";
import {
  applyPrefixPick,
  describeLinuxLayout,
  describeLinuxSource,
  describePrefixPick,
  isLinuxLayout,
} from "./linux-logic";

export interface GameFolderPageProps {
  initialGame: GameState;
  knownBuilds: GameBuild[];
  onPickFolder: () => Promise<FolderPickResult>;
  onConfirm: (manualBuild: number | null) => Promise<void>;
  onBack?: () => void;
  /** Linux only: looks for the game and its Wine prefix. Windows answers `unsupported`. */
  linux?: {
    detect: (apply: boolean) => Promise<LinuxLayout>;
    pickPrefix: () => Promise<WinePrefixPickResult>;
  };
}

const MISSING_FOLDER_ERROR = "This folder doesn't hold the game.";

function initialCandidate(game: GameState): GameFolderValid | null {
  if (game.status === "ready") {
    return {
      folderDisplay: game.folderDisplay,
      source: game.source,
      build: game.build,
      updateWaiting: game.updateWaiting,
    };
  }
  if (game.status === "unset") {
    return game.suggested;
  }
  return null;
}

function initialDisplayedFolder(game: GameState): string | null {
  if (game.status === "ready") return game.folderDisplay;
  if (game.status === "missing") return game.folderDisplay;
  return game.suggested ? game.suggested.folderDisplay : null;
}

function initialSelectedBuild(
  game: GameState,
  knownBuilds: readonly GameBuild[],
): string | null {
  const valid = initialCandidate(game);
  if (!valid || valid.source !== "manual" || valid.build === null) {
    return null;
  }
  return findKnownBuild(knownBuilds, valid.build) ? String(valid.build) : null;
}

export function GameFolderPage({
  initialGame,
  knownBuilds,
  onPickFolder,
  onConfirm,
  onBack,
  linux,
}: GameFolderPageProps) {
  const [candidate, setCandidate] = useState<GameFolderValid | null>(() =>
    initialCandidate(initialGame),
  );
  const [displayedFolder, setDisplayedFolder] = useState<string | null>(() =>
    initialDisplayedFolder(initialGame),
  );
  const [folderError, setFolderError] = useState<string | null>(() =>
    initialGame.status === "missing" ? MISSING_FOLDER_ERROR : null,
  );
  const [selectedBuild, setSelectedBuild] = useState<string | null>(() =>
    initialSelectedBuild(initialGame, knownBuilds),
  );
  const [picking, setPicking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  // Null until the look on Linux is done, and for good on Windows (nothing below shows then).
  const [layout, setLayout] = useState<LinuxLayout | null>(null);
  const [looking, setLooking] = useState(false);
  const [prefixNote, setPrefixNote] = useState<string | null>(null);

  async function look() {
    if (!linux) return;
    setLooking(true);
    try {
      const found = await linux.detect(true);
      setLayout(isLinuxLayout(found) ? found : null);
    } catch {
      setLayout(null);
    } finally {
      setLooking(false);
    }
  }

  useEffect(() => {
    void look();
    // Once, when the page opens.
  }, []);

  const sortedBuilds = useMemo(
    () => sortBuildsNewestFirst(knownBuilds),
    [knownBuilds],
  );
  const buildOptions = useMemo(
    () =>
      sortedBuilds.map((entry) => ({
        id: String(entry.build),
        label: formatBuildOption(entry),
      })),
    [sortedBuilds],
  );

  const matchedSteamBuild = useMemo(
    () =>
      candidate && candidate.source === "steam"
        ? findKnownBuild(knownBuilds, candidate.build)
        : undefined,
    [candidate, knownBuilds],
  );

  const needsManualBuild =
    candidate !== null &&
    candidate.source === "manual" &&
    sortedBuilds.length > 0 &&
    selectedBuild === null;

  const canConfirm =
    candidate !== null && !needsManualBuild && !picking && !confirming;

  async function handleBrowse() {
    setPicking(true);
    setConfirmError(null);
    try {
      const result = await onPickFolder();
      if (result.outcome === "cancelled") {
        return;
      }
      if (result.outcome === "invalid") {
        setCandidate(null);
        setDisplayedFolder(result.folderDisplay);
        setFolderError(result.reason);
        setSelectedBuild(null);
        return;
      }
      setCandidate({
        folderDisplay: result.folderDisplay,
        source: result.source,
        build: result.build,
        updateWaiting: result.updateWaiting,
      });
      setDisplayedFolder(result.folderDisplay);
      setFolderError(null);
      setPrefixNote(null);
      void look();
      if (result.source === "manual") {
        setSelectedBuild(
          result.build !== null && findKnownBuild(knownBuilds, result.build)
            ? String(result.build)
            : null,
        );
      } else {
        setSelectedBuild(null);
      }
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  }

  async function handlePickPrefix() {
    if (!linux || !layout) return;
    setPicking(true);
    setPrefixNote(null);
    try {
      const result = await linux.pickPrefix();
      setLayout(applyPrefixPick(layout, result));
      // The notice under the folder already says what a prefix with no game data needs.
      setPrefixNote(result.outcome === "notAPrefix" ? describePrefixPick(result) : null);
    } catch (err) {
      setPrefixNote(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  }

  async function handleConfirm() {
    if (!candidate) return;
    setConfirming(true);
    setConfirmError(null);
    try {
      const manualBuild =
        candidate.source === "steam"
          ? null
          : selectedBuild !== null
            ? Number(selectedBuild)
            : null;
      await onConfirm(manualBuild);
    } catch (err) {
      setConfirmError(err instanceof Error ? err.message : String(err));
    } finally {
      setConfirming(false);
    }
  }

  return (
    <section className="my-auto flex w-full max-w-[560px] flex-col gap-6">
      <header className="flex flex-col items-start gap-3">
        <Wordmark size="hero" />
        <h1 className="headline text-section leading-none text-text">
          IS THIS YOUR GAME?
        </h1>
      </header>

      <div className="flex flex-col gap-4">
        {layout && layout.status === "found" && !folderError ? (
          <div className="flex flex-col gap-3 rounded-2xl border border-line bg-raised/40 p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="headline text-label leading-none tracking-label text-text">
                Found it
              </span>
              {describeLinuxSource(layout.source) ? (
                <span className="text-small text-second">{describeLinuxSource(layout.source)}</span>
              ) : null}
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-small text-second">Game folder</span>
              <span className="text-body text-text">
                <PathText path={displayedFolder ?? layout.gameFolder ?? ""} />
              </span>
            </div>
            {layout.prefix ? (
              <div className="flex flex-col gap-1">
                <span className="text-small text-second">Wine prefix</span>
                <span className="text-body text-text">
                  <PathText path={layout.prefix} />
                </span>
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="plain"
                icon={Folder}
                onClick={() => void handleBrowse()}
                disabled={picking || confirming}
              >
                Change
              </Button>
              <Button
                variant="plain"
                onClick={() => void handlePickPrefix()}
                disabled={picking || confirming}
              >
                Choose Wine prefix
              </Button>
            </div>
          </div>
        ) : (
          <Field label="Game folder" required error={folderError}>
          <div className="flex items-start gap-2">
            <div
              className={cn(
                "min-h-(--button-height) min-w-0 flex-1 rounded-lg border border-line bg-raised px-3 py-[7px] text-body",
                displayedFolder ? "text-text" : "text-second",
              )}
            >
              {displayedFolder ? <PathText path={displayedFolder} /> : "No folder chosen"}
            </div>
            <Button
              variant="plain"
              icon={Folder}
              onClick={() => void handleBrowse()}
              disabled={picking || confirming}
            >
              Browse
            </Button>
          </div>
          </Field>
        )}

        {layout && layout.status !== "found" ? (
          <NoticeBar
            role="status"
            action={
              layout.status === "neverRun"
                ? { label: "Check again", onClick: () => void look(), disabled: looking || picking }
                : layout.status === "noPrefix"
                  ? {
                      label: "Choose Wine prefix",
                      onClick: () => void handlePickPrefix(),
                      disabled: picking || confirming,
                    }
                  : undefined
            }
          >
            {describeLinuxLayout(layout)}
          </NoticeBar>
        ) : null}

        {layout && layout.status === "neverRun" ? (
          <div>
            <Button
              variant="plain"
              onClick={() => void handlePickPrefix()}
              disabled={picking || confirming}
            >
              Choose Wine prefix
            </Button>
          </div>
        ) : null}

        {prefixNote ? (
          <NoticeBar role="status" tone="plain">
            {prefixNote}
          </NoticeBar>
        ) : null}

        {candidate && candidate.source === "steam" ? (
          <div className="flex flex-col gap-2 rounded-2xl border border-line bg-raised/40 p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="numeral text-body font-medium text-text">
                  {candidate.build !== null
                    ? `Build ${candidate.build}`
                    : "Build unknown"}
                </span>
                {matchedSteamBuild ? (
                  <span className="numeral text-small text-second">
                    {formatShortDate(matchedSteamBuild.date)}
                    {matchedSteamBuild.label?.trim()
                      ? ` · ${matchedSteamBuild.label.trim()}`
                      : ""}
                  </span>
                ) : null}
              </div>
              <span className="text-small text-second">Steam</span>
            </div>

            {candidate.updateWaiting ? (
              <div className="flex items-center gap-2 text-small text-text">
                <TriangleAlert
                  className="size-4 shrink-0 text-amber"
                  aria-hidden="true"
                />
                <span>Steam update waiting</span>
              </div>
            ) : null}
          </div>
        ) : null}

        {candidate && candidate.source === "manual" ? (
          <div className="flex flex-col gap-3 rounded-2xl border border-line bg-raised/40 p-4">
            <p className="text-small text-second">No Steam record found.</p>

            {sortedBuilds.length > 0 ? (
              <Field label="Game build" required>
                <Select
                  label="Game build"
                  placeholder="Choose your game build"
                  required
                  options={buildOptions}
                  value={selectedBuild}
                  onChange={setSelectedBuild}
                />
              </Field>
            ) : (
              <p className="text-small text-second">
                No builds list available offline. Installs will wait until a
                build is known.
              </p>
            )}
          </div>
        ) : null}
      </div>

      {confirmError ? (
        <p role="alert" className="text-small text-text">
          {confirmError}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        {onBack ? (
          <Button
            variant="plain"
            onClick={onBack}
            disabled={picking || confirming}
          >
            Back
          </Button>
        ) : null}
        <Button
          variant="primary"
          disabled={!canConfirm}
          onClick={() => void handleConfirm()}
        >
          Confirm
        </Button>
      </div>
    </section>
  );
}
