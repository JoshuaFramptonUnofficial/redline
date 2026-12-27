import { AudioLines, SlidersHorizontal, SquareTerminal, ToggleRight } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { PageHeader, SectionTitle } from "@/parts/blocks";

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

/** What OpenRH will be, for everyone who does not have it. It says nothing about getting it. */
export function Teaser() {
  return (
    <div className="flex max-w-[960px] flex-col gap-10 pb-20">
      <div className="flex flex-col gap-4">
        <PageHeader title="OpenRH" actions={<span className="text-body text-second">Coming soon</span>} />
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
