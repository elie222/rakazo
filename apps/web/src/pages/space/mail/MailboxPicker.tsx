import { Trans, useLingui } from "@lingui/react/macro";
import type { MailMailboxDto } from "@rakazo/contracts";
import { Field, FieldLabel, OptionSelect } from "@rakazo/ui-web";
import { useId } from "react";

export function MailboxPicker({
  mailboxes,
  value,
  onValueChange,
  orientation,
}: {
  mailboxes: readonly MailMailboxDto[];
  value: string;
  onValueChange: (mailboxId: string) => void;
  orientation?: "horizontal";
}) {
  const { t } = useLingui();
  const id = useId();
  return (
    <Field orientation={orientation} className="*:data-[slot=field-label]:flex-none">
      <FieldLabel htmlFor={id}>
        <Trans>Mailbox</Trans>
      </FieldLabel>
      <OptionSelect
        id={id}
        size="sm"
        className="min-w-0"
        value={value}
        onValueChange={onValueChange}
        options={mailboxes.map((mailbox) => ({
          value: mailbox.id,
          label: `${mailbox.displayName} (${mailbox.address ?? t`No active address`})`,
        }))}
      />
    </Field>
  );
}
