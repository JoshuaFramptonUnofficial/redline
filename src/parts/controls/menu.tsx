import { isValidElement, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export interface MenuItemOption {
  id: string;
  label: string;
  danger?: boolean;
  icon?: LucideIcon;
  /** Leaves the icon's room free when there is none, so the labels line up. */
  inset?: boolean;
}

export interface MenuProps {
  trigger: ReactNode;
  items: MenuItemOption[];
  onSelect: (id: string) => void;
  align?: "start" | "end";
}

export function Menu({ trigger, items, onSelect, align = "end" }: MenuProps) {
  const isElement = isValidElement(trigger);
  const isNonButtonIntrinsic =
    isElement && typeof trigger.type === "string" && trigger.type !== "button";

  return (
    <DropdownMenu>
      {isElement ? (
        <DropdownMenuTrigger
          render={trigger}
          nativeButton={!isNonButtonIntrinsic}
        />
      ) : (
        <DropdownMenuTrigger>{trigger}</DropdownMenuTrigger>
      )}
      <DropdownMenuContent
        side="bottom"
        align={align}
        sideOffset={4}
        className="glass w-auto min-w-40 rounded-lg border border-line bg-glass-menu p-1 text-text shadow-md ring-0 duration-150 ease-(--ease-out)"
      >
        {items.map((item) => {
          const Icon = item.icon;
          return (
            <DropdownMenuItem
              key={item.id}
              data-danger={item.danger ? "" : undefined}
              onClick={() => onSelect(item.id)}
              className="h-8 cursor-pointer gap-2 rounded-md px-4 py-0 text-text transition-colors duration-(--time-state) focus:bg-hover focus:text-text"
            >
              {Icon ? (
                <Icon className="size-4 text-second" aria-hidden="true" />
              ) : item.inset ? (
                <span className="size-4" aria-hidden="true" />
              ) : null}
              <span className="text-body">{item.label}</span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
