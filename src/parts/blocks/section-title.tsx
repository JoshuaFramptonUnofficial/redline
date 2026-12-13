import { cn } from "@/lib/utils";

export interface SectionTitleProps {
  children: string;
  className?: string;
}

export function SectionTitle({ children, className }: SectionTitleProps) {
  return (
    <div className={cn("flex min-w-0 flex-col items-start gap-2", className)}>
      <h2 className="headline max-w-full truncate text-section leading-none text-text">
        {children}
      </h2>
      <span
        aria-hidden="true"
        className="block h-(--line-red) w-(--line-section) bg-red"
      />
    </div>
  );
}
