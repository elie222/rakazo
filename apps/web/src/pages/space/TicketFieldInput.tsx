import { useLingui } from "@lingui/react/macro";
import type { TicketField } from "@rakazo/contracts";
import { TICKET_FIELD_TEXT_MAX_LENGTH } from "@rakazo/contracts";
import { Input, OptionSelect } from "@rakazo/ui-web";

/** A stand-in for no value that no choice can equal, since choices hold no NUL character. */
const NO_CHOICE = "\u0000";

/**
 * The control for one field's value, as the raw text it holds. A choice is committed as soon as
 * it is picked; typed text is committed on blur or Enter. Without `onCommit` it only reports
 * changes, for a form that is saved as a whole.
 */
export function TicketFieldInput({
  id,
  field,
  value,
  onChange,
  onCommit,
  required = field.required ?? false,
  disabled = false,
}: {
  id: string;
  field: Pick<TicketField, "name" | "type" | "choices"> & { required?: boolean };
  value: string;
  onChange: (value: string) => void;
  onCommit?: (value: string) => void;
  required?: boolean;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  if (field.choices.length)
    return (
      <OptionSelect
        id={id}
        value={value || null}
        onValueChange={(next) => {
          const raw = next === NO_CHOICE ? "" : next;
          onChange(raw);
          onCommit?.(raw);
        }}
        disabled={disabled}
        required={required}
        options={[
          ...(required ? [] : [{ value: NO_CHOICE, label: t`None` }]),
          ...field.choices.map((choice) => ({ value: choice, label: choice })),
        ]}
      />
    );
  return (
    <Input
      id={id}
      type={field.type}
      value={value}
      step={field.type === "number" ? "any" : undefined}
      maxLength={field.type === "text" ? TICKET_FIELD_TEXT_MAX_LENGTH : undefined}
      onChange={(event) => onChange(event.target.value)}
      onBlur={
        onCommit
          ? (event) => {
              // A number the browser cannot read reports as empty, which would clear the value.
              if (!event.currentTarget.validity.badInput) onCommit(value);
            }
          : undefined
      }
      onKeyDown={
        onCommit
          ? (event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              if (!event.currentTarget.validity.badInput) onCommit(value);
            }
          : undefined
      }
      disabled={disabled}
      required={required}
    />
  );
}
