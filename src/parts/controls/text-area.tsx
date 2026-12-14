import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export interface TextAreaProps
  extends Omit<
    ComponentProps<"textarea">,
    "value" | "onChange" | "className"
  > {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  rows?: number;
  className?: string;
}

export function TextArea({
  value,
  onChange,
  placeholder,
  rows = 4,
  className,
  ...rest
}: TextAreaProps) {
  return (
    <textarea
      value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={placeholder}
      rows={rows}
      className={cn(
        "min-h-[96px] w-full resize-y rounded-lg border border-line bg-raised px-3 py-2.5 text-body leading-[21px] text-text transition-colors duration-(--time-state) placeholder:text-second hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text disabled:pointer-events-none disabled:bg-raised disabled:opacity-45",
        className,
      )}
      {...rest}
    />
  );
}
