import { useLingui } from "@lingui/react/macro";
import type { TicketField } from "@rakazo/contracts";
import { TICKET_FIELD_TEXT_MAX_LENGTH } from "@rakazo/contracts";
import { Input, OptionSelect } from "@rakazo/ui-web";
import { isComposingKey } from "../shell/shell-shortcuts";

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
  /** Null when the browser could not read a typed number, which keeps the saved value. */
  onCommit?: (value: string | null) => void;
  required?: boolean;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  function commitTyped(input: HTMLInputElement) {
    if (!onCommit) return;
    // A number the browser cannot read reports as empty; dropping it keeps the saved value and
    // leaves no invalid input to block the form around it.
    if (input.validity.badInput) {
      input.value = "";
      onCommit(null);
    } else onCommit(value);
  }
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
      onBlur={onCommit ? (event) => commitTyped(event.currentTarget) : undefined}
      onKeyDown={
        onCommit
          ? (event) => {
              if (event.key !== "Enter" || isComposingKey(event.nativeEvent)) return;
              event.preventDefault();
              commitTyped(event.currentTarget);
            }
          : undefined
      }
      disabled={disabled}
      required={required}
    />
  );
}
