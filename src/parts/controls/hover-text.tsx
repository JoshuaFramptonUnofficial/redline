import type { ReactNode } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

export interface HoverTextProps {
  text: string;
  children: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  delay?: number;
}

export function HoverText({
  text,
  children,
  side = "top",
  delay = 400,
}: HoverTextProps) {
  if (!text) return <>{children}</>;

  return (
    <TooltipProvider delay={delay}>
      <Tooltip>
        {/* Wrap in a span so tooltips work on icons, custom parts and disabled buttons without nesting <button>. */}
        <TooltipTrigger render={<span className="inline-flex" />}>
          {children}
        </TooltipTrigger>
        <TooltipContent
          side={side}
          sideOffset={4}
          className="max-w-[300px] rounded-lg border border-line bg-raised px-2.5 py-1.5 text-text duration-(--time-state)"
        >
          <span className="text-small leading-normal">{text}</span>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
