import { Trans, useLingui } from "@lingui/react/macro";
import type { ConnectionOwnerChoice } from "@rakazo/core";
import { OptionSelect } from "@rakazo/ui-web";
import { useId } from "react";
import { SettingsRow } from "../settings/SettingsRows";

export function ConnectionOwnerPicker({
  organizationName,
  value,
  onChange,
}: {
  organizationName: string;
  value: ConnectionOwnerChoice;
  onChange: (value: ConnectionOwnerChoice) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  return (
    <SettingsRow
      label={<Trans>Available to</Trans>}
      labelFor={id}
      control={
        <OptionSelect
          id={id}
          aria-labelledby={`${id}-label`}
          className="w-56 max-w-full"
          value={value}
          onValueChange={(owner) => onChange(owner === "organization" ? "organization" : "me")}
          options={[
            { value: "me", label: t`Just me` },
            { value: "organization", label: t`Everyone in ${organizationName} Organization` },
          ]}
        />
      }
    />
  );
}
