import { useState } from "react";
import { ChevronDown, TriangleAlert } from "lucide-react";
import type { OpenRhStatus } from "@/bridge/openrh";
import { cn } from "@/lib/utils";
import { Switch } from "@/parts/controls";
import {
  formatRunDate,
  groupModules,
  patchLook,
  patchName,
  type ModuleGroup,
} from "./openrh-logic";

export interface ModulesTabProps {
  status: OpenRhStatus;
  onPatch: (patchId: string, enabled: boolean) => void;
}

/** What the last run loaded, and a switch for each patch. */
export function ModulesTab({ status, onPatch }: ModulesTabProps) {
  const [open, setOpen] = useState<string | null>(null);
  const run = status.lastRun;
  if (!run) {
    return (
      <p className="text-body text-second">
        Start the game with OpenRH on once. The mods that use it are listed here afterwards.
      </p>
    );
  }
  const groups = groupModules(run);
  const when = formatRunDate(run.startedAtUtc);

  return (
    <div className="flex max-w-[860px] flex-col gap-3 pb-20">
      {groups.map((group) => (
        <ModuleRow
          key={group.id}
          group={group}
          open={open === group.id}
          onToggle={() => setOpen(open === group.id ? null : group.id)}
          status={status}
          onPatch={onPatch}
        />
      ))}
      <p className="text-small text-second">
        {when ? `As it was at the last start, ${when}. ` : ""}
        {run.legacyMelonMods.length > 0
          ? `${run.legacyMelonMods.length} other MelonLoader ${run.legacyMelonMods.length === 1 ? "mod" : "mods"} loaded as well. `
          : ""}
        A patch you switch changes at the next start.
      </p>
    </div>
  );
}

const LOOK_WORD: Record<ModuleGroup["look"], string> = {
  on: "Running",
  waiting: "Waiting",
  broken: "Did not start",
};

function ModuleRow({
  group,
  open,
  onToggle,
  status,
  onPatch,
}: {
  group: ModuleGroup;
  open: boolean;
  onToggle: () => void;
  status: OpenRhStatus;
  onPatch: (patchId: string, enabled: boolean) => void;
}) {
  const broken = group.patches.filter((patch) => patchLook(patch) === "broken").length;
  const disabled = new Set(status.disabledPatches.map((id) => id.trim().toLowerCase()));

  return (
    <section className="rounded-2xl border border-line bg-raised/40">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full cursor-pointer items-center gap-4 rounded-2xl px-5 py-3 text-left transition-colors duration-(--time-state) hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-name font-semibold text-text">{group.name}</span>
            <span className="numeral text-small text-second">{group.version}</span>
            <span className="text-small text-second">{group.author}</span>
          </span>
          {group.note ? (
            <span className="text-small break-words text-second">{group.note}</span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-small text-second">
          {group.look === "broken" || broken > 0 ? (
            <TriangleAlert className="size-4 text-amber" aria-hidden="true" />
          ) : null}
          {broken > 0 ? `${broken} of ${group.patches.length} don't fit` : LOOK_WORD[group.look]}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 text-second transition-transform duration-(--time-state)",
            open && "rotate-180",
          )}
        />
      </button>
      {open ? (
        <ul className="flex flex-col border-t border-line px-5 py-2">
          {group.patches.length === 0 ? (
            <li className="py-2 text-small text-second">No patches in the last run.</li>
          ) : null}
          {group.patches.map((patch) => {
            const look = patchLook(patch);
            const name = patchName(patch);
            return (
              <li key={patch.id} className="flex items-center gap-4 py-2">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-body text-text">{name}</span>
                  {look === "broken" && patch.reason ? (
                    <span className="flex items-start gap-1.5 text-small break-words text-second">
                      <TriangleAlert
                        className="mt-px size-3.5 shrink-0 text-amber"
                        aria-hidden="true"
                      />
                      {patch.reason}
                    </span>
                  ) : null}
                </span>
                <Switch
                  checked={!disabled.has(patch.id.toLowerCase())}
                  disabled={status.gameRunning}
                  onChange={(enabled) => onPatch(patch.id, enabled)}
                  label={name}
                />
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
