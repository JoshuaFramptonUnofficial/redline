import type { ComponentProps } from "react";
import type { LucideIcon } from "lucide-react";
import { Button as KitButton } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface ButtonProps
  extends Omit<
    ComponentProps<typeof KitButton>,
    "variant" | "size" | "className"
  > {
  variant: "primary" | "plain";
  icon?: LucideIcon;
  className?: string;
}

export function Button({
  variant,
  icon: Icon,
  className,
  children,
  ...props
}: ButtonProps) {
  return (
    <KitButton
      variant="default"
      size="default"
      className={cn(
        "h-(--button-height) cursor-pointer gap-2 rounded-lg px-4 font-bold headline tracking-label shadow-none transition-colors duration-(--time-state) active:not-aria-[haspopup]:translate-y-0 disabled:pointer-events-none disabled:opacity-45",
        variant === "primary"
          ? "border-transparent bg-red text-on-red hover:bg-red-hover active:bg-red-press"
          : "border-line bg-raised text-text hover:bg-raised-hover active:bg-raised-press",
        className,
      )}
      {...props}
    >
      {Icon && <Icon className="size-4" aria-hidden="true" />}
      <span className="text-label leading-none">{children}</span>
    </KitButton>
  );
}
