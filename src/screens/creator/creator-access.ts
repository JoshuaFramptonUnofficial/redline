// The pure rules of who sees creator tools, and what the unlock dialog shows.
import type { CreatorError, CreatorStatus } from "@/bridge/creator";
import type { CatalogueListing } from "@/catalogue/types";

/**
 * Whether the signed-in creator owns or co-owns a mod. Once the tools were unlocked the server's
 * list rules; before that the mods list has only names to go by. Either way the server decides
 * again on every action.
 */
export function ownsListing(
  status: CreatorStatus | null,
  ownIds: ReadonlySet<string> | null,
  listing: Pick<CatalogueListing, "id" | "creator" | "coOwners">,
): boolean {
  const name = status?.creator?.displayName;
  if (!name) return false;
  if (ownIds) return ownIds.has(listing.id);
  return listing.creator === name || listing.coOwners.includes(name);
}

export type UnlockView =
  /** Asks for the code of the creator's authenticator app. */
  | "code"
  /** Sends the creator to Discord once more. */
  | "discord"
  /** The creator terms wait in the Creator Portal. */
  | "terms"
  /** Switched off for everybody. */
  | "off"
  /** Signed out, or no creator any more. */
  | "refused";

/** Which view the dialog opens with. */
export function unlockView(status: CreatorStatus | null): UnlockView {
  if (!status) return "refused";
  if (!status.enabled) return "off";
  if (!status.creator) return "refused";
  if (!status.creator.termsAccepted) return "terms";
  return status.creator.hasTwoFactor ? "code" : "discord";
}

/** Where an answer of the server moves the dialog to, or null to stay and show its sentence. */
export function viewAfterError(error: CreatorError): UnlockView | null {
  switch (error.code) {
    case "CREATOR_TOOLS_OFF":
      return "off";
    case "TERMS_REQUIRED":
      return "terms";
    case "CODE_REQUIRED":
      return "code";
    case "CODE_NOT_SET_UP":
      return "discord";
    case "SIGNIN_REQUIRED":
    case "NOT_A_CREATOR":
      return "refused";
    default:
      return null;
  }
}
