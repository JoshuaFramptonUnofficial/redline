import { useId } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";

export interface TickBoxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}

export function TickBox({ checked, onChange, label, disabled }: TickBoxProps) {
  const id = useId();

  return (
    <label
      htmlFor={id}
      className={cn(
        "inline-flex cursor-pointer items-center gap-2 select-none",
        disabled && "pointer-events-none opacity-45",
      )}
    >
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={onChange}
        disabled={disabled}
        className="cursor-pointer border-second bg-transparent duration-(--time-state) disabled:opacity-100 data-checked:border-text data-checked:bg-text data-checked:text-window dark:bg-transparent dark:data-checked:bg-text"
      />
      <span className="text-body text-text">{label}</span>
    </label>
  );
}
