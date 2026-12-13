import { Toggle } from "@/components/ui/toggle";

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
            className="relative h-(--chip-height) min-w-0 cursor-pointer rounded-full border border-line bg-raised px-3 font-normal text-second transition-colors duration-(--time-state) hover:bg-raised-hover hover:text-text active:bg-raised-press aria-pressed:bg-raised aria-pressed:text-text aria-pressed:hover:bg-raised-hover data-[state=on]:bg-raised disabled:pointer-events-none disabled:opacity-45"
          >
            <span className="relative inline-flex flex-col items-center">
              <span className="text-label leading-none">{option.label}</span>
              {chosen && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-full mt-0.5 h-0.5 w-4 bg-red"
                />
              )}
            </span>
          </Toggle>
        );
      })}
    </div>
  );
}
