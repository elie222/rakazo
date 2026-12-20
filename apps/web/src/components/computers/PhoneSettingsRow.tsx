import { Trans, useLingui } from "@lingui/react/macro";
import type { UserPhoneSummary } from "@rakazo/contracts";
import { phoneAliasSchema } from "@rakazo/contracts";
import { pairedPhoneLabel, readablePhoneAlias } from "@rakazo/core";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
} from "@rakazo/ui-web";
import type { QueryKey } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { Pencil, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { useSave } from "../../lib/query/query";
import { IconTooltip } from "../IconTooltip";
import { SettingsRow } from "../settings/SettingsRows";

export function PhoneSettingsRow({
  phone,
  ambiguous,
  devicesKey,
  pending,
  onRemove,
}: {
  phone: UserPhoneSummary;
  ambiguous: boolean;
  devicesKey: QueryKey;
  pending: boolean;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  const label = pairedPhoneLabel(phone);
  return (
    <SettingsRow
      label={
        <p className="flex min-w-0 items-baseline gap-2">
          <bdi className="wrap-anywhere">{phone.alias ?? phone.name}</bdi>
          <span className="shrink-0 text-body-sm text-muted-foreground">
            <Trans>Phone</Trans>
          </span>
        </p>
      }
      description={phone.alias ? <bdi className="wrap-anywhere">{phone.name}</bdi> : undefined}
      control={
        <>
          {phone.alias !== undefined && !ambiguous ? (
            <EditAlias
              key={JSON.stringify([devicesKey, phone.alias])}
              deviceId={phone.deviceId}
              label={label}
              alias={phone.alias}
              devicesKey={devicesKey}
              disabled={pending}
            />
          ) : null}
          <Button
            variant="destructive-ghost"
            size="icon"
            aria-label={t`Remove ${label}`}
            disabled={pending}
            onClick={onRemove}
          >
            <Trash2 />
          </Button>
        </>
      }
    />
  );
}

function EditAlias({
  deviceId,
  label,
  alias,
  devicesKey,
  disabled,
}: {
  deviceId: string;
  label: string;
  alias: string | null;
  devicesKey: QueryKey;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const client = useQueryClient();
  const inputId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const next = readablePhoneAlias(draft);
  const save = useSave({
    spaceId: null,
    save: (value: string | null, rpc) =>
      rpc.devices.setPhoneAlias({ deviceId, expectedAlias: alias, alias: value }),
    stale: [devicesKey],
    onSaved: () => setDraft(null),
    onFailed: () => client.invalidateQueries({ queryKey: devicesKey }),
    failed: t`Could not save`,
  });
  return (
    <>
      <IconTooltip label={t`Edit alias`}>
        <Button
          variant="ghost"
          size="icon"
          className="text-muted-foreground"
          aria-label={t`Edit alias for ${label}`}
          disabled={disabled || save.pending}
          onClick={() => setDraft(alias ?? "")}
        >
          <Pencil />
        </Button>
      </IconTooltip>
      {draft !== null ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !save.pending) setDraft(null);
          }}
        >
          <DialogContent showCloseButton={false}>
            <DialogTitle className="wrap-anywhere">
              <bdi>{label}</bdi>
            </DialogTitle>
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (next && next !== alias) save.run(next);
              }}
            >
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor={inputId}>
                    <Trans>Phone alias</Trans>
                  </FieldLabel>
                  <Input
                    id={inputId}
                    value={draft}
                    maxLength={phoneAliasSchema.maxLength ?? undefined}
                    disabled={save.pending}
                    onChange={(event) => setDraft(event.target.value)}
                  />
                </Field>
              </FieldGroup>
              <DialogFooter>
                {alias ? (
                  <Button
                    type="button"
                    className="sm:me-auto"
                    variant="ghost"
                    disabled={save.pending}
                    onClick={() => save.run(null)}
                  >
                    <Trans>Clear alias</Trans>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="secondary"
                  disabled={save.pending}
                  onClick={() => setDraft(null)}
                >
                  <Trans>Cancel</Trans>
                </Button>
                <Button type="submit" disabled={save.pending || !next || next === alias}>
                  <Trans>Save</Trans>
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
