import { Trans, useLingui } from "@lingui/react/macro";
import type { ConnectImapAccountInput } from "@rakazo/contracts";
import { Button, Field, FieldLabel, Input, SectionHeading } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useSave, useSpaceQueries } from "../../lib/query/query";

export function ExternalEmailAccounts() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const options = queries.mail.externalAccounts.list.queryOptions();
  const accounts = useQuery(options);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<{ id: string; address: string } | null>(null);
  const [draft, setDraft] = useState({
    address: "",
    host: "",
    username: "",
    password: "",
    smtpHost: "",
  });
  const prefix = useId();
  const clear = () => {
    setAdding(false);
    setDraft({ address: "", host: "", username: "", password: "", smtpHost: "" });
  };
  const stale = [options.queryKey, queries.mail.mailboxes.queryOptions().queryKey];
  const connect = useSave<ConnectImapAccountInput>({
    sensitive: true,
    save: (input, client) => client.mail.externalAccounts.connect(input),
    stale,
    failed: t`Couldn't connect email account`,
    onSaved: clear,
  });
  const disconnect = useSave<string>({
    save: (id, client) => client.mail.externalAccounts.disconnect({ id }),
    stale,
    failed: t`Couldn't disconnect email account`,
    onSaved: () => setRemoving(null),
  });
  const fields = [
    { key: "address", label: t`Email address`, type: "email", required: true },
    { key: "host", label: t`IMAP server (TLS port 993)`, type: "text", required: true },
    { key: "username", label: t`Username (defaults to email)`, type: "text", required: false },
    { key: "password", label: t`Password or app password`, type: "password", required: true },
    {
      key: "smtpHost",
      label: t`SMTP server (TLS port 465, optional)`,
      type: "text",
      required: false,
    },
  ] as const;
  return (
    <section className="mb-6 space-y-3" data-testid="external-email-accounts">
      <div className="flex items-center justify-between">
        <SectionHeading as="h2">
          <Trans>Email accounts</Trans>
        </SectionHeading>
        {!adding && (
          <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>
            <Trans>Add email</Trans>
          </Button>
        )}
      </div>
      {accounts.isError && (
        <Button variant="secondary" size="sm" onClick={() => void accounts.refetch()}>
          <Trans>Retry</Trans>
        </Button>
      )}
      {(accounts.data ?? []).map((account) => (
        <div
          key={account.id}
          className="flex items-center justify-between gap-2 rounded-lg border border-border p-3"
        >
          <div className="min-w-0">
            <div className="truncate text-body-sm">{account.address}</div>
            <div className="truncate text-caption text-muted-foreground">{account.host}</div>
          </div>
          <Button size="sm" variant="ghost" onClick={() => setRemoving(account)}>
            <Trans>Disconnect</Trans>
          </Button>
        </div>
      ))}
      {adding && (
        <form
          className="space-y-3 rounded-lg border border-border p-4"
          onSubmit={(event) => {
            event.preventDefault();
            connect.run({
              ...draft,
              username: draft.username.trim() || draft.address.trim(),
              smtpHost: draft.smtpHost.trim() || undefined,
            });
          }}
        >
          {fields.map((field) => (
            <Field key={field.key}>
              <FieldLabel htmlFor={prefix + field.key}>{field.label}</FieldLabel>
              <Input
                id={prefix + field.key}
                type={field.type}
                value={draft[field.key]}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, [field.key]: event.target.value }))
                }
                autoComplete={field.key === "password" ? "new-password" : "off"}
                required={field.required}
                disabled={connect.pending}
              />
            </Field>
          ))}
          <p className="text-caption text-muted-foreground">
            <Trans>Your login is saved in Vault. Bots cannot use it by default.</Trans>
          </p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={connect.pending} onClick={clear}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" disabled={connect.pending}>
              <Trans>Connect</Trans>
            </Button>
          </div>
        </form>
      )}
      <ConfirmDialog
        open={Boolean(removing)}
        onCancel={() => setRemoving(null)}
        title={<Trans>Disconnect email account?</Trans>}
        description={
          <Trans>This removes the login from Vault, not messages from the mail server.</Trans>
        }
        confirmLabel={t`Disconnect`}
        busy={disconnect.pending}
        onConfirm={() => {
          if (removing) disconnect.run(removing.id);
        }}
      />
    </section>
  );
}
