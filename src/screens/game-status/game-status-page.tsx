import { Folder, RefreshCw, RotateCcw, TriangleAlert } from "lucide-react";
import type { GameFolderValid, SetupSnapshot } from "@/bridge/types";
import { SectionTitle } from "@/parts/blocks";
import { Button } from "@/parts/controls";
import { findKnownBuild, formatShortDate } from "@/screens/first-run";

export interface GameStatusPageProps {
  snapshot: SetupSnapshot;
  game: GameFolderValid;
  rechecking: boolean;
  onChangeFolder: () => void;
  onRecheck: () => void;
  onResetFirstRun?: () => void;
}

/**
 * Temporary landing screen after First Run until Home, My Mods and Browse
 * arrive in Plans 4-6 (docs/PLAN-03-FIRST-RUN-AND-GAME-FOLDER.md, D9).
 */
export function GameStatusPage({
  snapshot,
  game,
  rechecking,
  onChangeFolder,
  onRecheck,
  onResetFirstRun,
}: GameStatusPageProps) {
  const matched = findKnownBuild(snapshot.knownBuilds, game.build);

  return (
    <div className="flex max-w-[720px] flex-col gap-6">
      <SectionTitle>Game</SectionTitle>

      <dl className="flex flex-col gap-4 rounded-2xl border border-line bg-raised/40 p-5">
        <div className="flex flex-col gap-1">
          <dt className="text-small text-second">Game folder</dt>
          <dd className="text-body break-all text-text">{game.folderDisplay}</dd>
        </div>

        <div className="flex flex-col gap-1">
          <dt className="text-small text-second">Game build</dt>
          <dd className="flex flex-wrap items-center gap-x-2 gap-y-1 text-body text-text">
            {game.build !== null ? (
              <span className="numeral">{game.build}</span>
            ) : (
              <span>Unknown</span>
            )}
            {matched ? (
              <span className="text-small text-second">
                · {formatShortDate(matched.date)}
                {matched.label ? ` · ${matched.label}` : ""}
              </span>
            ) : null}
            <span className="text-small text-second">
              · {game.source === "steam" ? "Steam" : "Non-Steam"}
            </span>
          </dd>
          {game.updateWaiting ? (
            <div className="mt-1 flex items-center gap-2 text-small text-text">
              <TriangleAlert className="size-4 shrink-0 text-amber" aria-hidden="true" />
              <span>Steam update waiting</span>
            </div>
          ) : null}
          {game.source === "manual" ? (
            <p className="mt-1 text-small text-second">Start the game from its folder.</p>
          ) : null}
        </div>

        <div className="flex flex-wrap gap-x-8 gap-y-2 border-t border-line pt-4">
          <div className="flex flex-col gap-0.5">
            <dt className="text-small text-second">Crash reports</dt>
            <dd className="text-body text-text">{snapshot.crashReports ? "On" : "Off"}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-small text-second">Terms</dt>
            <dd className="numeral text-body text-text">v{snapshot.termsAcceptedVersion}</dd>
          </div>
        </div>
      </dl>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="plain" icon={Folder} onClick={onChangeFolder}>
          Change game folder
        </Button>
        <Button
          variant="plain"
          icon={RefreshCw}
          onClick={onRecheck}
          disabled={rechecking}
        >
          Re-check build
        </Button>
        {onResetFirstRun ? (
          <Button variant="plain" icon={RotateCcw} onClick={onResetFirstRun}>
            Reset first run
          </Button>
        ) : null}
      </div>
    </div>
  );
}
