import {
  Select as KitSelect,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export interface SelectOption {
  id: string;
  label: string;
}

export interface SelectProps {
  label: string;
  options: SelectOption[];
  value: string | null;
  onChange: (id: string) => void;
  required?: boolean;
  placeholder?: string;
}

export function Select({
  label,
  options,
  value,
  onChange,
  required,
  placeholder,
}: SelectProps) {
  const items = options.map((option) => ({
    value: option.id,
    label: option.label,
  }));

  return (
    <KitSelect
      items={items}
      value={value}
      required={required}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger
        aria-label={label}
        className="w-full cursor-pointer rounded-lg border border-line bg-raised px-3 text-text transition-colors duration-(--time-state) hover:bg-raised-hover active:bg-raised-press disabled:pointer-events-none disabled:opacity-45 data-placeholder:text-second data-[size=default]:h-(--button-height) dark:bg-raised dark:hover:bg-raised-hover"
      >
        <SelectValue placeholder={placeholder} className="truncate text-body" />
      </SelectTrigger>
      <SelectContent
        side="bottom"
        align="start"
        sideOffset={4}
        alignItemWithTrigger={false}
        className="glass rounded-lg border border-line bg-glass-menu p-1 text-text shadow-md ring-0 duration-(--time-state)"
      >
        {options.map((option) => (
          <SelectItem
            key={option.id}
            value={option.id}
            className="h-8 cursor-pointer rounded-md py-0 pr-8 pl-3 text-text transition-colors duration-(--time-state) focus:bg-hover focus:text-text data-highlighted:bg-hover data-highlighted:text-text"
          >
            <span className="text-body">{option.label}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </KitSelect>
  );
}
