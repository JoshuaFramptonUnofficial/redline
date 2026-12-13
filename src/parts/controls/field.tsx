import type { ReactNode } from "react";
import {
  Field as KitField,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";

export interface FieldProps {
  label: string;
  required?: boolean;
  error?: string | null;
  htmlFor?: string;
  children: ReactNode;
}

export function Field({
  label,
  required,
  error,
  htmlFor,
  children,
}: FieldProps) {
  return (
    <KitField className="gap-2 *:w-auto">
      <FieldLabel htmlFor={htmlFor} className="gap-1 font-normal text-second">
        <span className="text-small leading-none">{label}</span>
        {required && (
          <span aria-hidden="true" className="text-small leading-none text-text">
            *
          </span>
        )}
      </FieldLabel>
      {children}
      {error ? (
        <FieldError className="text-text">
          <span className="text-small leading-normal">{error}</span>
        </FieldError>
      ) : null}
    </KitField>
  );
}
