import { TriangleAlert } from "lucide-react";
import type { GameFolderValid } from "@/bridge/types";
import type { GameBuild } from "@/catalogue/types";
import { Button } from "@/parts/controls";
import { Wordmark } from "@/parts/frame";
import { findKnownBuild, formatBuildOption } from "./format-build";

export interface DonePageProps {
  game: GameFolderValid;
  knownBuilds: GameBuild[];
  crashReports: boolean;
  onFinish: () => void;
}

export function DonePage({
  game,
  knownBuilds,
  crashReports,
  onFinish,
}: DonePageProps) {
  const matchedBuild = findKnownBuild(knownBuilds, game.build);
  const buildText =
    game.build === null
      ? "Unknown"
      : matchedBuild
        ? formatBuildOption(matchedBuild)
        : String(game.build);

  return (
    <section className="my-auto flex w-full max-w-[560px] flex-col gap-6">
      <header className="flex flex-col items-start gap-3">
        <Wordmark size="hero" />
        <h1 className="headline text-section leading-none text-text">DONE</h1>
      </header>

      <dl className="flex flex-col gap-4 rounded-2xl border border-line bg-raised/40 p-5">
        <div className="flex flex-col gap-1">
          <dt className="text-small text-second">Game folder</dt>
          <dd className="text-body break-all text-text">
            {game.folderDisplay}
          </dd>
        </div>

        <div className="flex flex-col gap-1 border-t border-line pt-4">
          <dt className="text-small text-second">Game build</dt>
          <dd className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="numeral text-body text-text">{buildText}</span>
              <span className="text-small text-second">
                {game.source === "steam" ? "Steam" : "Non-Steam"}
              </span>
            </div>

            {game.updateWaiting ? (
              <div className="flex items-center gap-2 text-small text-text">
                <TriangleAlert
                  className="size-4 shrink-0 text-amber"
                  aria-hidden="true"
                />
                <span>Steam update waiting</span>
              </div>
            ) : null}

            {game.source === "manual" ? (
              <p className="text-small text-second">
                Start the game from its folder.
              </p>
            ) : null}
          </dd>
        </div>

        <div className="flex flex-col gap-1 border-t border-line pt-4">
          <dt className="text-small text-second">Crash reports</dt>
          <dd className="text-body text-text">
            {crashReports ? "On" : "Off"}
          </dd>
        </div>
      </dl>

      <div className="flex items-center justify-end">
        <Button variant="primary" onClick={onFinish}>
          Open Redline
        </Button>
      </div>
    </section>
  );
}
