import type { ReactNode } from "react";
import type { OpenRhFolder } from "@/bridge/openrh";
import { SectionTitle } from "@/parts/blocks";
import { Button } from "@/parts/controls";

export interface GuideProps {
  /** Opens one of OpenRH's folders; absent while OpenRH is not in the game folder. */
  onOpenFolder?: (folder: OpenRhFolder) => void;
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <SectionTitle>{title}</SectionTitle>
      <div className="flex flex-col items-start gap-3 text-body text-text">{children}</div>
    </section>
  );
}

const EXAMPLE = `using OpenRH.API;

[assembly: RequiresOpenRh("0.2.0")]

[OpenRhModule(id: "yourname.my-mod", name: "My mod",
              version: "1.0.0", author: "Your name")]
public sealed class MyMod : OpenRhModule
{
    public override void OnInitialize(IRhContext context)
    {
        context.CreateLogger("MyMod").Info("Hello from my mod");
    }
}`;

/** What a player needs to know, and where a modder starts. */
export function Guide({ onOpenFolder }: GuideProps) {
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
          An OpenRH mod is a .NET 6 library that uses <code className="font-mono">OpenRH.API.dll</code>{" "}
          from the game&apos;s <code className="font-mono">UserLibs</code> folder. Put the finished
          DLL in <code className="font-mono">Mods\OpenRH</code>, start the game, and what it logs
          shows up in the terminal.
        </p>
        <pre className="w-full overflow-x-auto rounded-2xl border border-line bg-window p-4 font-mono text-small leading-5 select-text">
          {EXAMPLE}
        </pre>
        {onOpenFolder ? (
          <Button variant="plain" onClick={() => onOpenFolder("mods")}>
            Open the mods folder
          </Button>
        ) : null}
      </Part>
    </div>
  );
}
