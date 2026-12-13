import { Button } from "@/parts/controls";
import { PageHeader } from "@/parts/blocks";

export interface PushedExampleProps {
  onBack(): void;
}

// A mod page opens like this (docs/DESIGN-LANGUAGE.md 5.4): a full page with a back arrow,
// pushed in from the right over the page that was open, with the bar and the strip staying.
export function PushedExample({ onBack }: PushedExampleProps) {
  return (
    <div className="flex max-w-[720px] flex-col gap-4">
      <PageHeader title="A pushed page" onBack={onBack} />
      <p className="text-body leading-[21px] text-second">
        A mod opens as a full page with a back arrow. It pushes in from the right, and the bar
        and the strip stay where they are.
      </p>
      <div>
        <Button variant="plain" onClick={onBack}>
          Back
        </Button>
      </div>
    </div>
  );
}
