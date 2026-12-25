import { Cloud, MessageSquareReply, Pencil } from "lucide-react";

const PERKS = [
  {
    icon: Cloud,
    title: "Sync between PCs",
    detail: "Favourites, loadouts and settings",
  },
  {
    icon: Pencil,
    title: "Edit your bug reports",
    detail: "Change or withdraw them while they're open",
  },
  {
    icon: MessageSquareReply,
    title: "Support replies",
    detail: "Read and answer them in Redline",
  },
] as const;

/** The line above the list, shared by the first-time prompt and the signed-out Account sheet. */
export const PERKS_INTRO = "You don't need an account. Signing in with Discord adds:";

export function AccountPerks() {
  return (
    <ul className="flex flex-col divide-y divide-line border-y border-line">
      {PERKS.map(({ icon: Icon, title, detail }) => (
        <li key={title} className="flex items-start gap-3 py-3">
          {/* As tall as the title's line, so the icon sits level with it. */}
          <span className="flex h-[21px] shrink-0 items-center text-second" aria-hidden="true">
            <Icon className="size-4" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="text-body font-medium text-text">{title}</span>
            <span className="text-small text-second">{detail}</span>
          </div>
        </li>
      ))}
    </ul>
  );
}
