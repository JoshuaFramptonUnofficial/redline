import type { ComponentProps, MouseEvent } from "react";
import type { LucideIcon } from "lucide-react";
import { Button as KitButton } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { HoverText } from "./hover-text";

export interface IconButtonProps
  extends Omit<
    ComponentProps<typeof KitButton>,
    "children" | "variant" | "size" | "className" | "onClick"
  > {
  icon: LucideIcon;
  label: string;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  active?: boolean;
  className?: string;
}

export function IconButton({
  icon: Icon,
  label,
  onClick,
  disabled,
  active,
  className,
  ...rest
}: IconButtonProps) {
  return (
    <HoverText text={label}>
      <KitButton
        type="button"
        variant="ghost"
        size="icon"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          "size-(--icon-button-size) cursor-pointer rounded-full border-transparent bg-transparent text-second transition-colors duration-(--time-state) hover:bg-hover hover:text-text active:bg-raised-press active:not-aria-[haspopup]:translate-y-0 aria-expanded:bg-raised aria-expanded:text-text disabled:pointer-events-none disabled:opacity-45 dark:hover:bg-hover",
          active &&
            "bg-raised text-text hover:bg-raised-hover dark:hover:bg-raised-hover",
          className,
        )}
        {...rest}
      >
        <Icon className="size-4" aria-hidden="true" />
      </KitButton>
    </HoverText>
  );
}
