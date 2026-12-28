import type { ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import type { OpenRhFolder } from "@/bridge/openrh";
import { SectionTitle } from "@/parts/blocks";
import { Button } from "@/parts/controls";

export interface GuideProps {
  /** Opens one of OpenRH's folders; absent while OpenRH is not in the game folder. */
  onOpenFolder?: (folder: OpenRhFolder) => void;
  /** Opens a suggestion for the people who make OpenRH; null while it is not listed. */
  onAskForFeature: (() => void) | null;
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <SectionTitle>{title}</SectionTitle>
      <div className="flex flex-col items-start gap-3 text-body text-text">{children}</div>
    </section>
  );
}

/** OpenRH's own guides, kept in step with its releases. They are online once OpenRH is listed. */
const GUIDES_ADDRESS = "https://wotwmods.download/openrh/";

/** What a player needs to know, and where a modder starts. */
export function Guide({ onOpenFolder, onAskForFeature }: GuideProps) {
  return (
    <div className="flex max-w-[720px] flex-col gap-8 pb-20">
      <Part title="What it is">
        <p>
          Most mods can only swap things the game already knows. OpenRH lets a mod run its own code
          in the game, so it can fix and add things nothing else can. Mods that need it say so.
        </p>
        <p>
          That also means such a mod can do anything a program on your PC can. Only use ones from
          people you trust.
        </p>
      </Part>
      <Part title="On and off">
        <p>
          The switch at the top turns OpenRH on or off for the next start, also when you start the
          game from Steam. Your other mods are not touched. The first start after installing it, and
          after each game update, takes longer than usual.
        </p>
      </Part>
      <Part title="In the game">
        <p>
          Press Insert, or the key you picked at the first start, to open the overlay. It has the
          options of your mods, sounds and loading pictures.
        </p>
        <p>
          For your own sounds, name a WAV, OGG or MP3 file like the game sound it replaces. For
          loading pictures any PNG or JPG will do.
        </p>
        {onOpenFolder ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="plain" onClick={() => onOpenFolder("sounds")}>
              My sounds
            </Button>
            <Button variant="plain" onClick={() => onOpenFolder("loadingScreens")}>
              My loading pictures
            </Button>
          </div>
        ) : null}
      </Part>
      <Part title="After a game update">
        <p>
          A patch that no longer fits the game stays off by itself; the Mods tab shows which. If the
          game acts up, switch OpenRH off and try again. You can also keep the old game version in
          Settings, Game versions, and play that.
        </p>
      </Part>
      <Part title="Something is wrong">
        <p>
          Look for errors in the terminal, copy them and put them in a bug report for the mod. Your
          Windows user name is already taken out.
        </p>
      </Part>
      <Part title="Make your own mod">
        <p>
          An OpenRH mod is a small C# project. The SDK has one that already works, three examples,
          and guides from your first mod to publishing it. What your mod logs shows up in the
          terminal.
        </p>
        {onAskForFeature ? (
          <>
            <p>
              <a
                href={GUIDES_ADDRESS}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 underline underline-offset-4 focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                Guides and SDK
                <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
              </a>
            </p>
            <p>
              Is something missing that many mods could use? Ask for it. You get the answer in
              Redline.
            </p>
          </>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {onAskForFeature ? (
            <Button variant="plain" onClick={onAskForFeature}>
              Ask for a feature
            </Button>
          ) : null}
          {onOpenFolder ? (
            <Button variant="plain" onClick={() => onOpenFolder("mods")}>
              Open the mods folder
            </Button>
          ) : null}
        </div>
      </Part>
    </div>
  );
}
