import {
  RadioGroup as KitRadioGroup,
  RadioGroupItem,
} from "@/components/ui/radio-group";

export interface RadioOption {
  id: string;
  label: string;
}

export interface RadioGroupProps {
  name: string;
  options: RadioOption[];
  value: string;
  onChange: (id: string) => void;
  label?: string;
}

export function RadioGroup({
  name,
  options,
  value,
  onChange,
  label,
}: RadioGroupProps) {
  return (
    <KitRadioGroup
      name={name}
      value={value}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next);
      }}
      aria-label={label}
      className="grid w-full gap-2"
    >
      {options.map((option) => (
        <label
          key={option.id}
          className="inline-flex cursor-pointer items-center gap-2 select-none"
        >
          <RadioGroupItem
            value={option.id}
            className="cursor-pointer border-second bg-transparent transition-colors duration-(--time-state) data-checked:border-second data-checked:bg-transparent dark:bg-transparent dark:data-checked:bg-transparent [&_[data-slot=radio-group-indicator]>span]:bg-text"
          />
          <span className="text-body text-text">{option.label}</span>
        </label>
      ))}
    </KitRadioGroup>
  );
}
