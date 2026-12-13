import type { LucideIcon } from "lucide-react";
import { Button } from "@/parts/controls";

export interface EmptyStateAction {
  label: string;
  onClick: () => void;
}

export interface EmptyStateProps {
  title: string;
  action?: EmptyStateAction;
  icon?: LucideIcon;
}

export function EmptyState({ title, action, icon: Icon }: EmptyStateProps) {
  return (
    <div className="flex min-h-full w-full flex-1 flex-col items-center justify-center px-6 py-12 text-center">
      {Icon && (
        <Icon className="mb-4 size-6 text-second" aria-hidden="true" />
      )}
      <span
        aria-hidden="true"
        className="block h-(--line-red) w-(--line-section) bg-red"
      />
      <h2 className="mt-4 headline text-section leading-tight text-text">
        {title}
      </h2>
      {action && (
        <div className="mt-4">
          <Button variant="plain" onClick={action.onClick}>
            {action.label}
          </Button>
        </div>
      )}
    </div>
  );
}
