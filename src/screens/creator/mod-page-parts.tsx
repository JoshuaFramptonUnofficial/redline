// What the mod page gets extra for the mod's own creator. Nobody else gets any of it.
import type { CatalogueListing } from "@/catalogue/types";
import type { ModPageProps } from "@/screens/mod-page";
import { ModEditNotices, modPageEditor } from "./mod-editor";
import { NewVersion } from "./new-version-panel";
import { type CreatorTools, canEdit } from "./use-creator-tools";

export function creatorPageParts(
  tools: CreatorTools,
  listing: CatalogueListing,
  localOnly: boolean,
): Pick<ModPageProps, "onEdit" | "editBusy" | "editor" | "creatorNotice" | "newVersion"> {
  if (!canEdit(tools, listing, localOnly)) return {};
  const { access, edit, version } = tools;
  const editor = modPageEditor(listing.id, edit, access);
  return {
    onEdit: () => void edit.start(listing.id),
    editBusy: edit.busy === "opening",
    editor,
    creatorNotice: <ModEditNotices modId={listing.id} state={edit} />,
    // One thing at a time: a started version waits here until the page is saved.
    newVersion: editor ? undefined : (
      <NewVersion
        modId={listing.id}
        kind={listing.kind}
        versions={listing.versions.map((item) => item.version)}
        trusted={access.trusted}
        state={version}
      />
    ),
  };
}
