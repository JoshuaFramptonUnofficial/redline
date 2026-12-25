import { Confirm } from "@/parts/controls";
import { ModEditConflict } from "./mod-editor";
import { ClosedDialog } from "./closed-dialog";
import type { CreatorTools } from "./use-creator-tools";

/** The pop-ups of creator tools. They belong to no single page. */
export function CreatorDialogs({ tools }: { tools: CreatorTools }) {
  const { access, edit, version, leaving } = tools;
  return (
    <>
      <ModEditConflict state={edit} />
      <Confirm
        title="Leave without saving?"
        open={leaving.open}
        confirmLabel="Leave"
        cancelLabel="Stay"
        onConfirm={leaving.leave}
        onCancel={leaving.stay}
      >
        {version.dirty && edit.dirty
          ? "Your changes and the new version were not sent. They are lost when you leave."
          : version.dirty
            ? "The new version was not sent. Its file and text are lost when you leave."
            : "Your changes were not saved. They are lost when you leave."}
      </Confirm>
      <ClosedDialog access={access} />
    </>
  );
}
