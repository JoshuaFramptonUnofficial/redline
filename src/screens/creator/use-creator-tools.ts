import type { CatalogueListing } from "@/catalogue/types";
import type { PlayerAccount } from "@/bridge/types";
import { useCreator } from "./use-creator";
import { useLeaveGuard } from "./use-leave-guard";
import { useModEdit } from "./use-mod-edit";
import { useNewVersion } from "./use-new-version";

export type CreatorTools = ReturnType<typeof useCreatorTools>;

/** Everything a creator can do in Redline, in one place for the app to hand around. */
export function useCreatorTools(account: PlayerAccount | null, onSaved: () => void) {
  const access = useCreator(account?.roles.creator ? account.id : null);
  const edit = useModEdit(access, onSaved);
  const version = useNewVersion(access);
  const unsaved = edit.dirty || version.dirty;
  const leaving = useLeaveGuard(unsaved, () => {
    edit.stop();
    edit.dismissNotice();
    version.close();
  });
  return { access, edit, version, unsaved, leaving };
}

/** Whether the mod page gets an Edit button. */
export function canEdit(
  tools: Pick<CreatorTools, "access">,
  listing: Pick<CatalogueListing, "id" | "creator" | "coOwners">,
  localOnly: boolean,
): boolean {
  return !localOnly && tools.access.owns(listing);
}
