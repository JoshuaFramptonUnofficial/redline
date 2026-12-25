import { Button, Dialog } from "@/parts/controls";
import type { NewerValue } from "./edit-draft";

export interface ConflictDialogProps {
  open: boolean;
  values: readonly NewerValue[];
  onKeepMine: () => void;
  onUseNewer: () => void;
  /** Closing keeps what was typed, like Keep mine. */
  onClose: () => void;
}

/** Shows what somebody changed meanwhile. Nothing is saved from here. */
export function ConflictDialog({
  open,
  values,
  onKeepMine,
  onUseNewer,
  onClose,
}: ConflictDialogProps) {
  return (
    <Dialog
      title="This mod changed meanwhile"
      description="It was edited somewhere else while you were typing. Look at what is newer, then save again."
      open={open}
      onClose={onClose}
    >
      <ConflictValues values={values} />
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="plain" onClick={onUseNewer}>
          Drop mine
        </Button>
        <Button variant="primary" onClick={onKeepMine}>
          Keep mine
        </Button>
      </div>
    </Dialog>
  );
}

export function ConflictValues({ values }: { values: readonly NewerValue[] }) {
  if (values.length === 0) {
    return <p className="text-body text-text">Nothing you can edit here is different.</p>;
  }
  return (
    <ul className="flex flex-col gap-2">
      {values.map((value) => (
        <li
          key={value.id}
          className="flex flex-col gap-2 rounded-lg border border-line bg-raised/40 px-4 py-3"
        >
          <span className="text-body font-medium text-text">{value.name}</span>
          <dl className="grid grid-cols-[4rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-body">
            <dt className="text-second">Newer</dt>
            <dd className="line-clamp-4 break-words whitespace-pre-line text-text">{value.newer}</dd>
            {value.mine !== null ? (
              <>
                <dt className="text-second">Yours</dt>
                <dd className="line-clamp-4 break-words whitespace-pre-line text-text">
                  {value.mine}
                </dd>
              </>
            ) : null}
          </dl>
        </li>
      ))}
    </ul>
  );
}
