import { Toggle } from "@/components/ui/toggle";
import { cn } from "@/lib/utils";

export interface ChipOption {
  id: string;
  label: string;
}

export interface ChipsProps {
  options: ChipOption[];
  value: string[];
  onChange: (ids: string[]) => void;
  label?: string;
}

export function Chips({ options, value, onChange, label }: ChipsProps) {
  function toggle(id: string, pressed: boolean) {
    if (pressed) {
      onChange(value.includes(id) ? value : [...value, id]);
    } else {
      onChange(value.filter((item) => item !== id));
    }
  }

  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {options.map((option) => {
        const chosen = value.includes(option.id);
        return (
          <Toggle
            key={option.id}
            pressed={chosen}
            onPressedChange={(pressed) => toggle(option.id, pressed)}
            className={cn(
              "relative h-(--chip-height) min-w-0 cursor-pointer rounded-full border bg-raised px-3 font-normal transition-colors duration-(--time-state) hover:bg-raised-hover hover:text-text active:bg-raised-press aria-pressed:bg-raised aria-pressed:text-text aria-pressed:hover:bg-raised-hover data-[state=on]:bg-raised disabled:pointer-events-none disabled:opacity-45",
              chosen
                ? "border-red text-text ring-1 ring-inset ring-red"
                : "border-line text-second",
            )}
          >
            <span className="text-label leading-none">{option.label}</span>
          </Toggle>
        );
      })}
    </div>
  );
}
