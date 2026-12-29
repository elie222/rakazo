import { Trans, useLingui } from "@lingui/react/macro";
import type { ModelHeaderRow } from "@rakazo/contracts";
import { Button, Input } from "@rakazo/ui-web";
import { X } from "lucide-react";
import { useId } from "react";

export function ModelHeadersEditor({
  rows,
  savedNames = [],
  onChange,
  disabled,
  maxRows = 8,
  maxValueLength = 1024,
}: {
  rows: ModelHeaderRow[] | null;
  savedNames?: string[];
  onChange: (rows: ModelHeaderRow[]) => void;
  disabled?: boolean;
  maxRows?: number;
  maxValueLength?: number;
}) {
  const { t } = useLingui();
  const visible = rows ?? savedNames.map((name) => ({ name, value: "" }));
  const ids = useId();
  const nameId = (index: number) => `${ids}-${index}`;
  return (
    <fieldset className="mt-4 space-y-2" disabled={disabled}>
      <legend className="text-body">
        <Trans>Headers</Trans>
      </legend>
      {visible.map((row, index) => (
        <div className="flex items-center gap-2" key={`${visible.length}:${index}`}>
          <span id={nameId(index)} className="sr-only">
            {row.name}
          </span>
          <Input
            aria-label={t`Header name`}
            placeholder={t`Header name`}
            value={row.name}
            autoComplete="off"
            maxLength={256}
            onChange={(event) =>
              onChange(
                visible.map((entry, i) =>
                  i === index ? { ...entry, name: event.target.value } : entry,
                ),
              )
            }
          />
          <Input
            aria-label={t`Header value`}
            aria-describedby={nameId(index)}
            type="password"
            disabled={disabled}
            placeholder={savedNames.includes(row.name) ? "••••••••" : t`Header value`}
            value={row.value}
            autoComplete="new-password"
            maxLength={maxValueLength}
            onChange={(event) =>
              onChange(
                visible.map((entry, i) =>
                  i === index ? { ...entry, value: event.target.value } : entry,
                ),
              )
            }
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t`Remove header`}
            aria-describedby={nameId(index)}
            onClick={() => onChange(visible.filter((_, i) => i !== index))}
          >
            <X />
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={visible.length >= maxRows}
        onClick={() => onChange([...visible, { name: "", value: "" }])}
      >
        <Trans>Add header</Trans>
      </Button>
    </fieldset>
  );
}
