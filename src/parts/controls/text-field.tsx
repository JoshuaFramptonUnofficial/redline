import type { ComponentProps } from "react";
import type { LucideIcon } from "lucide-react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export interface TextFieldProps
  extends Omit<
    ComponentProps<typeof Input>,
    "value" | "onChange" | "className"
  > {
  value: string;
  onChange: (value: string) => void;
  leadingIcon?: LucideIcon;
  placeholder?: string;
  className?: string;
}

export function TextField({
  value,
  onChange,
  leadingIcon: LeadingIcon,
  placeholder,
  className,
  ...rest
}: TextFieldProps) {
  return (
    <div className={cn("relative flex w-full items-center text-body", className)}>
      <Input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className={cn(
          "peer h-(--button-height) w-full rounded-lg border border-line bg-raised py-0 text-[length:inherit] leading-[inherit] text-text transition-colors duration-(--time-state) placeholder:text-second hover:bg-raised-hover disabled:pointer-events-none disabled:bg-raised disabled:opacity-45 md:text-[length:inherit] dark:bg-raised dark:disabled:bg-raised",
          LeadingIcon ? "pr-3 pl-9" : "px-3",
        )}
        {...rest}
      />
      {LeadingIcon && (
        <LeadingIcon
          aria-hidden="true"
          className="pointer-events-none absolute left-3 size-4 text-second peer-disabled:opacity-45"
        />
      )}
    </div>
  );
}
