// The pure rules of who sees creator tools, and what is shown when they do not open.
import type { CreatorError, CreatorStatus } from "@/bridge/creator";
import type { CatalogueListing } from "@/catalogue/types";

/**
 * Whether the signed-in creator owns or co-owns a mod. Once the tools are open the server's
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

/** Why the tools did not open, as far as the creator can do something about it. */
export type ClosedReason =
  /** The creator terms wait in the Creator Portal. */
  | "terms"
  /** Switched off for everybody. */
  | "off"
  /** Signed out, or no creator any more. */
  | "refused"
  /** Anything else: the server's sentence says it. */
  | "other";

export function closedReason(error: CreatorError): ClosedReason {
  switch (error.code) {
    case "CREATOR_TOOLS_OFF":
      return "off";
    case "TERMS_REQUIRED":
      return "terms";
    case "SIGNIN_REQUIRED":
    case "NOT_A_CREATOR":
      return "refused";
    default:
      return "other";
  }
}
