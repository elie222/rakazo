import { ROUTINE_WATCH_MAX_MINUTES, ROUTINE_WATCH_MIN_MINUTES } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { Field, FieldLabel } from "./components/ui/field.js";
import { Input } from "./components/ui/input.js";

export function CheckInterval({
  id,
  label,
  unit,
  value,
  onChange,
  onBlur,
}: {
  id: string;
  label: ReactNode;
  unit: ReactNode;
  value: string | number;
  onChange: (value: string) => void;
  onBlur?: () => void;
}) {
  return (
    <Field orientation="horizontal" className="w-fit text-body text-muted-foreground">
      <FieldLabel htmlFor={id} className="font-normal text-muted-foreground">
        {label}
      </FieldLabel>
      <Input
        id={id}
        aria-describedby={`${id}-unit`}
        type="number"
        step={1}
        min={ROUTINE_WATCH_MIN_MINUTES}
        max={ROUTINE_WATCH_MAX_MINUTES}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
        className="w-20"
      />
      <span id={`${id}-unit`}>{unit}</span>
    </Field>
  );
}
