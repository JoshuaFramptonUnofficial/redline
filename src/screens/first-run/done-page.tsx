import { ArrowUpRight, TriangleAlert } from "lucide-react";
import type { GameFolderValid } from "@/bridge/types";
import type { CatalogueListing, GameBuild } from "@/catalogue/types";
import { cn } from "@/lib/utils";
import { Button } from "@/parts/controls";
import { Wordmark } from "@/parts/frame";
import { resolvePictureUrl } from "@/screens/browse";
import { findKnownBuild, formatBuildOption } from "./format-build";
import { resolveRecommendedMods } from "./recommended-mods";

export interface DonePageProps {
  game: GameFolderValid;
  knownBuilds: GameBuild[];
  crashReports: boolean;
  listings?: readonly CatalogueListing[];
  onFinish: () => void;
  onOpenMod?: (modId: string) => void;
}

export function DonePage({
  game,
  knownBuilds,
  crashReports,
  listings = [],
  onFinish,
  onOpenMod,
}: DonePageProps) {
  const matchedBuild = findKnownBuild(knownBuilds, game.build);
  const buildText =
    game.build === null
      ? "Unknown"
      : matchedBuild
        ? formatBuildOption(matchedBuild)
        : String(game.build);
  const recommended = resolveRecommendedMods(listings);

  return (
    <section className="my-auto flex w-full max-w-[600px] flex-col gap-5">
      <header className="flex flex-col items-start gap-2.5">
        <Wordmark size="hero" />
        <h1 className="headline text-section leading-none text-text">READY</h1>
      </header>

      <dl className="flex flex-col gap-2.5 rounded-2xl border border-line bg-raised/40 px-5 py-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <dt className="text-small text-second">Game build</dt>
          <dd className="flex flex-wrap items-baseline gap-2">
            <span className="numeral text-small font-medium text-text">{buildText}</span>
            <span className="text-small text-second">
              · {game.source === "steam" ? "Steam" : "Non-Steam"}
            </span>
          </dd>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-line pt-2.5">
          <dt className="text-small text-second">Crash reports</dt>
          <dd className="text-small text-text">{crashReports ? "On" : "Off"}</dd>
        </div>

        {game.updateWaiting ? (
          <div className="flex items-center gap-2 border-t border-line pt-2.5 text-small text-text">
            <TriangleAlert className="size-4 shrink-0 text-amber" aria-hidden="true" />
            <span>Steam update waiting</span>
          </div>
        ) : null}

        {game.source === "manual" ? (
          <p className="border-t border-line pt-2.5 text-small text-second">
            Start the game from its folder.
          </p>
        ) : null}
      </dl>

      <div className="flex flex-col gap-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="headline text-label tracking-label text-second">
            Recommended mods to try
          </h2>
          {recommended.some((item) => item.modId !== null) && onOpenMod ? (
            <span className="text-small text-second">Click a mod to open it</span>
          ) : null}
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          {recommended.map((item) => {
            const pictureUrl = resolvePictureUrl(item.screenshot ?? undefined);
            const interactive = item.modId !== null && Boolean(onOpenMod);
            const cardContent = (
              <>
                <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-line/60 bg-window/60">
                  {pictureUrl ? (
                    <img
                      src={pictureUrl}
                      alt=""
                      className="h-full w-full object-cover transition-transform duration-(--time-state) group-hover:scale-[1.03]"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center px-3 text-center">
                      <span className="headline text-label tracking-label text-second">
                        {item.title}
                      </span>
                    </div>
                  )}
                </div>
                <div className="flex flex-1 flex-col gap-1">
                  <div className="flex items-start justify-between gap-1.5">
                    <span className="text-body font-medium leading-snug text-text">
                      {item.title}
                    </span>
                    {interactive ? (
                      <ArrowUpRight
                        className="mt-0.5 size-3.5 shrink-0 text-second transition-colors duration-(--time-state) group-hover:text-text"
                        aria-hidden="true"
                      />
                    ) : null}
                  </div>
                  {item.creator ? (
                    <span className="text-small text-second">by {item.creator}</span>
                  ) : null}
                  <p className="text-small leading-snug text-second">{item.tagline}</p>
                </div>
              </>
            );

            if (interactive && item.modId && onOpenMod) {
              const targetModId = item.modId;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => onOpenMod(targetModId)}
                  className={cn(
                    "group flex flex-col gap-2.5 rounded-2xl border border-line bg-raised/40 p-3 text-left transition-colors duration-(--time-state)",
                    "hover:border-accent/60 hover:bg-raised/70",
                    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  )}
                >
                  {cardContent}
                </button>
              );
            }

            return (
              <div
                key={item.key}
                className="flex flex-col gap-2.5 rounded-2xl border border-line bg-raised/40 p-3 text-left"
              >
                {cardContent}
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex items-center justify-end">
        <Button variant="primary" onClick={onFinish}>
          Open Redline
        </Button>
      </div>
    </section>
  );
}
