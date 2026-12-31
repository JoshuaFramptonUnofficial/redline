import { countUse } from "@/count-use";
import { Check, ChevronUp, HardDriveDownload, Plus, Settings } from "lucide-react";
import type { VersionsSnapshot } from "@/bridge/openrh";
import { Button, IconButton, Menu } from "@/parts/controls";
import {
  buildToKeep,
  hasVersionChoice,
  invitesFirstCopy,
  MANAGE,
  pickedLabel,
  versionChoices,
} from "./versions-logic";

/** Goes to the same place as `MANAGE`, where the copy is made. */
const KEEP_FIRST = "keep-first";

export interface VersionPickerProps {
  versions: VersionsSnapshot;
  /** `steam`, `installed` or a kept version's id. */
  onSelect: (target: string) => void;
  onManage: () => void;
}

/** The small button beside Play that says which game version it starts, and changes it. */
export function VersionPicker({ versions, onSelect, onManage }: VersionPickerProps) {
  if (invitesFirstCopy(versions)) {
    return (
      <IconButton
        icon={Plus}
        label="Keep this game version"
        className="border-line bg-raised hover:bg-raised-hover"
        onClick={() => {
          countUse("versions_plus");
          onManage();
        }}
      />
    );
  }
  if (!hasVersionChoice(versions)) return null;
  const label = pickedLabel(versions);
  const unkept = buildToKeep(versions);
  return (
    <Menu
      trigger={
        label ? (
          <Button variant="plain" icon={ChevronUp} className="max-w-56 rounded-full">
            {label}
          </Button>
        ) : (
          <IconButton
            icon={ChevronUp}
            label="Game version"
            className="border-line bg-raised hover:bg-raised-hover"
          />
        )
      }
      items={[
        ...versionChoices(versions).map((choice) => ({
          id: choice.id,
          label: choice.label,
          icon: choice.chosen ? Check : undefined,
          inset: true,
        })),
        ...(unkept === null
          ? []
          : [{ id: KEEP_FIRST, label: `Keep ${unkept} first`, icon: HardDriveDownload }]),
        { id: MANAGE, label: "Game versions", icon: Settings },
      ]}
      onSelect={(id) => (id === MANAGE || id === KEEP_FIRST ? onManage() : onSelect(id))}
    />
  );
}
