import { Trans, useLingui } from "@lingui/react/macro";
import { Button, RadioGroup, RadioGroupItem, Spinner } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";

/** Picks one of the saved versions, newest first, and restores it. */
export function RestoreVersionDialog({
  versions,
  description,
  error,
  busy,
  onCancel,
  onRestore,
  onView,
}: {
  /** Undefined until they are read. */
  versions: readonly { key: string; label: string }[] | undefined;
  description: ReactNode;
  error: ReactNode;
  busy: boolean;
  onCancel: () => void;
  onRestore: (key: string) => void;
  onView?: (key: string) => void;
}) {
  const { t } = useLingui();
  const [chosen, setChosen] = useState<string | null>(null);
  const selected = versions?.find((version) => version.key === chosen) ?? versions?.[0];
  return (
    <ConfirmDialog
      open
      onCancel={onCancel}
      busy={busy}
      confirmDisabled={!selected}
      variant="default"
      title={<Trans>Restore earlier version</Trans>}
      description={description}
      error={error}
      confirmLabel={busy ? <Trans>Restoring…</Trans> : <Trans>Restore</Trans>}
      onConfirm={() => {
        if (selected) onRestore(selected.key);
      }}
    >
      {versions ? (
        <div className="max-h-72 overflow-y-auto">
          <RadioGroup
            aria-label={t`Saved at`}
            value={selected?.key}
            onValueChange={(value) => setChosen(String(value))}
          >
            {versions.map((version) => (
              <div key={version.key} className="flex items-center">
                {/* biome-ignore lint/a11y/noLabelWithoutControl: the wrapped RadioGroupItem is the control. */}
                <label className="flex flex-1 cursor-pointer items-center gap-3 rounded-lg px-1 py-1.5 text-body text-foreground">
                  <RadioGroupItem value={version.key} />
                  {version.label}
                </label>
                {onView ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t`View ${version.label}`}
                    onClick={() => onView(version.key)}
                  >
                    <Trans>View</Trans>
                  </Button>
                ) : null}
              </div>
            ))}
          </RadioGroup>
        </div>
      ) : error ? null : (
        <Spinner />
      )}
    </ConfirmDialog>
  );
}
