import { cn } from "@/lib/utils";

export interface WordmarkProps {
  className?: string;
}

export function Wordmark({ className }: WordmarkProps) {
  return (
    <span
      className={cn(
        "headline inline-block pl-1 text-name leading-none tracking-label text-text",
        className,
      )}
    >
      <span className="block">REDLINE</span>
      <span aria-hidden="true" className="mt-0.5 block h-(--line-red) w-full bg-red" />
    </span>
  );
}
