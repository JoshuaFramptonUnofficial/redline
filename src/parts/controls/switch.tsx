import { Switch as KitSwitch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
  className,
}: SwitchProps) {
  return (
    <KitSwitch
      checked={checked}
      onCheckedChange={onChange}
      aria-label={label}
      disabled={disabled}
      className={cn(
        "cursor-pointer transition-colors duration-(--time-state) ease-out",
        "data-[size=default]:h-5 data-[size=default]:w-9",
        "data-checked:border-transparent data-checked:bg-red",
        "data-unchecked:border-line data-unchecked:bg-raised dark:data-unchecked:bg-raised",
        "data-disabled:pointer-events-none data-disabled:opacity-45",
        // 16px knob inside a 34px inner track leaves 1px beside each 1px border (2px outer inset).
        "[&>[data-slot=switch-thumb]]:shadow-none [&>[data-slot=switch-thumb]]:duration-(--time-state) [&>[data-slot=switch-thumb]]:ease-out",
        "[&>[data-slot=switch-thumb]]:data-checked:translate-x-[17px] [&>[data-slot=switch-thumb]]:data-checked:bg-on-red",
        "[&>[data-slot=switch-thumb]]:data-unchecked:translate-x-[1px] [&>[data-slot=switch-thumb]]:data-unchecked:bg-second",
        className,
      )}
    />
  );
}
