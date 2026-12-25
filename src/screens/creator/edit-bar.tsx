import { Undo2 } from "lucide-react";
import { Button } from "@/parts/controls";
import type { BarWords } from "./edit-draft";

export interface EditBarProps {
  words: BarWords;
  changeCount: number;
  hasProblems: boolean;
  saving: boolean;
  /** Anything else that is running, such as adding a picture. */
  busy: boolean;
  onDiscard: () => void;
  onDone: () => void;
  onSave: () => void;
}

/** Stays at the bottom of the page while it is edited, and says what the main button will do. */
export function EditBar({
  words,
  changeCount,
  hasProblems,
  saving,
  busy,
  onDiscard,
  onDone,
  onSave,
}: EditBarProps) {
  const changed = changeCount > 0;
  return (
    // The room at the right is the Play button's, which floats over every page.
    <div data-edit-bar className="sticky bottom-0 z-10 [@media(max-height:480px)]:-bottom-5 mr-[72px] min-[1180px]:mr-0">
      <section
        aria-label="Your changes"
        className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-2xl border border-line bg-raised px-4 py-2.5 [@media(max-height:480px)]:py-1.5"
      >
        <div role="status" className="flex min-w-0 flex-1 basis-60 flex-col gap-0.5">
          <span className="text-body text-text">{words.count}</span>
          <span className="text-small text-second">
            {hasProblems ? "Check the marked fields first." : words.explain}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {changed ? (
            <Button variant="plain" icon={Undo2} disabled={saving} onClick={onDiscard}>
              Discard
            </Button>
          ) : (
            <Button variant="plain" onClick={onDone}>
              Done
            </Button>
          )}
          <Button
            variant="primary"
            disabled={!changed || hasProblems || saving || busy}
            onClick={onSave}
          >
            {saving ? "Saving…" : words.button}
          </Button>
        </div>
      </section>
    </div>
  );
}
