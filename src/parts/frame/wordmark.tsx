import { cn } from "@/lib/utils";

export interface WordmarkProps {
  size?: "bar" | "hero";
  className?: string;
}

export function Wordmark({ size = "bar", className }: WordmarkProps) {
  return (
    <span
      className={cn(
        "headline inline-block leading-none tracking-label text-text",
        size === "bar" ? "pl-1 text-name" : "text-page-title",
        className,
      )}
    >
      <span className="block">REDLINE</span>
      <span
        aria-hidden="true"
        className={cn(
          "block h-(--line-red) w-full bg-red",
          size === "bar" ? "mt-0.5" : "mt-1",
        )}
      />
    </span>
  );
}
