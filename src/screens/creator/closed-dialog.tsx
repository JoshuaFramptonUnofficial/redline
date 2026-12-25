import { useState } from "react";
import { ExternalLink } from "lucide-react";
import { bridge } from "@/bridge";
import type { CreatorError } from "@/bridge/creator";
import { Button, Dialog } from "@/parts/controls";
import { closedReason } from "./creator-access";
import type { CreatorAccess } from "./use-creator";

export function openPortal(): void {
  void bridge.creator.openPortal().catch(() => {});
}

/** Says why creator tools did not open, after the creator asked for something that needs them. */
export function ClosedDialog({ access }: { access: CreatorAccess }) {
  const [busy, setBusy] = useState(false);
  const again = async () => {
    setBusy(true);
    await access.open();
    setBusy(false);
  };
  return (
    <Dialog title="Creator tools" open={access.dialogOpen} onClose={access.closeDialog}>
      {access.problem ? (
        <ClosedView problem={access.problem} busy={busy} onAgain={() => void again()} />
      ) : null}
    </Dialog>
  );
}

/** The sentence that says why the tools are closed. */
export function closedText(problem: CreatorError): string {
  switch (closedReason(problem)) {
    case "terms":
      return "Accept the creator terms in the Creator Portal first.";
    case "off":
      return "Creator tools in Redline are switched off right now. The Creator Portal still works.";
    case "refused":
      return "Sign in with the Discord account that owns your mods, then try again.";
    case "other":
      return problem.message;
  }
}

export function ClosedView({
  problem,
  busy,
  onAgain,
}: {
  problem: CreatorError;
  busy: boolean;
  onAgain: () => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <p role="alert" className="text-body text-text">
        {closedText(problem)}
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="plain" disabled={busy} onClick={onAgain}>
          Try again
        </Button>
        <Button variant="primary" icon={ExternalLink} onClick={openPortal}>
          Open Creator Portal
        </Button>
      </div>
    </div>
  );
}
