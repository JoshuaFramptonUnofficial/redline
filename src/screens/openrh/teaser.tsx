import { AudioLines, SlidersHorizontal, SquareTerminal, ToggleRight } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { PageHeader, SectionTitle } from "@/parts/blocks";
import { Button, HoverText } from "@/parts/controls";
import type { OpenRhOffer } from "./openrh-logic";

const FEATURES: { icon: LucideIcon; title: string; text: string }[] = [
  {
    icon: ToggleRight,
    title: "One switch",
    text: "On or off for the next start. Your other mods stay as they are.",
  },
  {
    icon: SquareTerminal,
    title: "Live terminal",
    text: "See what your mods are doing while the game runs.",
  },
  {
    icon: SlidersHorizontal,
    title: "Settings and keys",
    text: "Change the options of every mod in one place.",
  },
  {
    icon: AudioLines,
    title: "Your own sounds",
    text: "Use your own sounds and loading pictures without making a mod.",
  },
];

export interface TeaserProps {
  offer: OpenRhOffer;
  gameRunning: boolean;
  onOpenListing: (() => void) | null;
  onSwitchOn: () => void;
}

/**
 * What OpenRH is, for everyone who does not have it. While it is not in the mods list the page says
 * nothing about getting it, so nobody goes looking; then it leads to OpenRH's own listing.
 */
export function Teaser({ offer, gameRunning, onOpenListing, onSwitchOn }: TeaserProps) {
  const action =
    offer === "switchOn" ? (
      <HoverText text={gameRunning ? "Close the game first" : "Puts OpenRH back into the game folder"}>
        <span className="inline-flex">
          <Button variant="primary" disabled={gameRunning} onClick={onSwitchOn}>
            Switch on
          </Button>
        </span>
      </HoverText>
    ) : offer === "install" && onOpenListing ? (
      <Button variant="primary" onClick={onOpenListing}>
        Get OpenRH
      </Button>
    ) : (
      <span className="text-body text-second">Coming soon</span>
    );
  return (
    <div className="flex max-w-[960px] flex-col gap-10 pb-20">
      <div className="flex flex-col gap-4">
        <PageHeader title="OpenRH" actions={action} />
        <p className="max-w-[640px] text-name leading-6 text-text">
          Most mods can only swap things the game already knows. OpenRH lets a mod run its own code
          in the game, so it can fix and add things nothing else can.
        </p>
      </div>

      <ul className="grid grid-cols-2 gap-4">
        {FEATURES.map(({ icon: Icon, title, text }) => (
          <li
            key={title}
            className="flex items-start gap-4 rounded-2xl border border-line bg-raised/40 p-5"
          >
            <Icon className="mt-0.5 size-5 shrink-0 text-text" aria-hidden="true" />
            <div className="flex flex-col gap-1">
              <h3 className="text-name font-medium text-text">{title}</h3>
              <p className="text-body text-second">{text}</p>
            </div>
          </li>
        ))}
      </ul>

      <section className="flex flex-col gap-3">
        <SectionTitle>Good to know</SectionTitle>
        <p className="max-w-[640px] text-body text-second">
          A mod with its own code can do anything a program on your PC can. Only use ones from
          people you trust. Mods that need OpenRH will say so.
        </p>
      </section>
    </div>
  );
}
