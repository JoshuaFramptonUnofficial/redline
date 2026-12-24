import { Cloud, LogIn, MessageSquareReply, Pencil } from "lucide-react";
import { Button, Dialog } from "@/parts/controls";

export interface AccountPromoDialogProps {
  open: boolean;
  busy?: boolean;
  onSignIn: () => void;
  onDismiss: () => void;
}

const PERKS = [
  {
    icon: Cloud,
    title: "Sync favourites, mod loadouts & settings",
    detail: "Across PCs (mod IDs & toggles only — never your game files).",
  },
  {
    icon: Pencil,
    title: "Edit or withdraw your bug reports",
    detail: "Anytime while they're open (still anonymous by default).",
  },
  {
    icon: MessageSquareReply,
    title: "Reply directly to support requests",
    detail: "And see staff responses right inside Redline.",
  },
] as const;

/**
 * One-time welcome dialog shown once after first-time setup completes.
 * Cleanly dismissible forever via "Maybe later" or closing the dialog.
 */
export function AccountPromoDialog({
  open,
  busy = false,
  onSignIn,
  onDismiss,
}: AccountPromoDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onDismiss}
      title="Sign in to Redline"
      description="Optional — Redline works great without an account, or sign in with Discord to unlock:"
    >
      <ul className="flex flex-col gap-3">
        {PERKS.map((perk) => {
          const Icon = perk.icon;
          return (
            <li
              key={perk.title}
              className="flex items-start gap-3 rounded-xl border border-line bg-raised/60 p-3.5"
            >
              <span
                className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-card text-red"
                aria-hidden="true"
              >
                <Icon className="size-4" />
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-body font-medium text-text">{perk.title}</span>
                <span className="text-small text-second">{perk.detail}</span>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
        <Button variant="plain" onClick={onDismiss} disabled={busy}>
          Maybe later
        </Button>
        <Button variant="primary" icon={LogIn} onClick={onSignIn} disabled={busy}>
          {busy ? "Opening Discord…" : "Sign in with Discord"}
        </Button>
      </div>
    </Dialog>
  );
}
