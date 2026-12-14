import type { LucideIcon } from "lucide-react";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

export interface SegmentedOption {
  id: string;
  label: string;
  icon?: LucideIcon;
  ariaLabel?: string;
}

export interface SegmentedProps {
  label: string;
  options: SegmentedOption[];
  value: string;
  onChange: (id: string) => void;
}

export function Segmented({ label, options, value, onChange }: SegmentedProps) {
  return (
    <ToggleGroup
      multiple={false}
      spacing={0}
      value={value ? [value] : []}
      onValueChange={(next) => {
        // Keep one segment chosen when the active segment is clicked again.
        const picked = next[0];
        if (picked !== undefined && picked !== value) {
          onChange(picked);
        }
      }}
      aria-label={label}
      className="h-(--chip-height) gap-0 overflow-hidden rounded-lg border border-line bg-raised p-0"
    >
      {options.map((option) => {
        const Icon = option.icon;
        return (
          <ToggleGroupItem
            key={option.id}
            value={option.id}
            aria-label={option.ariaLabel ?? (option.label || undefined)}
            className="h-full min-w-0 cursor-pointer gap-1.5 rounded-none bg-transparent px-2 font-normal text-second transition-colors duration-(--time-state) hover:bg-hover hover:text-text active:bg-raised-press aria-pressed:bg-raised-hover aria-pressed:text-text aria-pressed:hover:bg-raised-hover data-[state=on]:bg-raised-hover disabled:pointer-events-none disabled:opacity-45"
          >
            {Icon && <Icon className="size-4" aria-hidden="true" />}
            {option.label && (
              <span className="text-label leading-none">{option.label}</span>
            )}
          </ToggleGroupItem>
        );
      })}
    </ToggleGroup>
  );
}
