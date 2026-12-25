import { LogIn } from "lucide-react";
import { Button, Dialog } from "@/parts/controls";
import { AccountPerks, PERKS_INTRO } from "./account-perks";

export interface AccountPromoDialogProps {
  open: boolean;
  busy?: boolean;
  onSignIn: () => void;
  onDismiss: () => void;
}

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
      description={PERKS_INTRO}
    >
      <AccountPerks />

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
