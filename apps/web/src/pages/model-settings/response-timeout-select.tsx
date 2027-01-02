import { responseTimeoutChoices } from "@rakazo/core";
import {
  responseTimeoutDefaultLabel,
  responseTimeoutLabel,
  responseTimeoutMinutesLabel,
} from "@rakazo/i18n/models/response-timeout";
import { OptionSelect } from "@rakazo/ui-web";

const DEFAULT_CHOICE = "default";

/** A response timeout in minutes, or null to follow the level above. */
export function ResponseTimeoutSelect({
  id,
  value,
  inherited,
  onChange,
  disabled,
}: {
  id?: string;
  value: number | null;
  inherited?: number | null;
  onChange: (minutes: number | null) => void;
  disabled?: boolean;
}) {
  return (
    <OptionSelect
      id={id}
      aria-label={responseTimeoutLabel()}
      className="w-48 max-w-full text-foreground"
      disabled={disabled}
      value={value === null ? DEFAULT_CHOICE : String(value)}
      options={[
        { value: DEFAULT_CHOICE, label: responseTimeoutDefaultLabel(inherited) },
        ...responseTimeoutChoices(value).map((minutes) => ({
          value: String(minutes),
          label: responseTimeoutMinutesLabel(minutes),
        })),
      ]}
      onValueChange={(next) => onChange(next === DEFAULT_CHOICE ? null : Number(next))}
    />
  );
}
