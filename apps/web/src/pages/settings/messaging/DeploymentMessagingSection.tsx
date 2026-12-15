import { Trans, useLingui } from "@lingui/react/macro";
import type { DeploymentMessagingProvider } from "@rakazo/contracts";
import { fetchFresh } from "@rakazo/core/query";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  OptionSelect,
  SectionHeading,
  toast,
  useCopyText,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, CopyIcon, EllipsisIcon } from "lucide-react";
import { useId, useState } from "react";
import { SettingsGroup, SettingsRow } from "../../../components/settings/SettingsRows";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { useSpaceRpc } from "../../../lib/query/space-rpc";
import { errorText } from "../../../lib/query/user-error";

type FieldSpec = {
  key: string;
  label: string;
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
  defaultValue?: string;
  options?: readonly { value: string; label: string }[];
};

const PROVIDER_META: Record<string, { label: string; fields: readonly FieldSpec[] }> = {
  slack: {
    label: "Slack",
    fields: [
      {
        key: "botToken",
        label: "Bot token",
        secret: true,
        required: true,
        placeholder: "xoxb-...",
      },
      { key: "signingSecret", label: "Signing secret", secret: true, required: true },
    ],
  },
  teams: {
    label: "Microsoft Teams",
    fields: [
      { key: "appId", label: "App ID", required: true },
      { key: "appPassword", label: "App password", secret: true, required: true },
      { key: "appTenantId", label: "Tenant ID", required: true },
    ],
  },
  telegram: {
    label: "Telegram",
    fields: [
      { key: "botToken", label: "Bot token", secret: true, required: true },
      { key: "webhookSecret", label: "Webhook secret", secret: true, required: true },
    ],
  },
  "linq-whatsapp": {
    label: "WhatsApp (Linq)",
    fields: [
      { key: "phoneNumber", label: "Phone number", required: true, placeholder: "+33155500001" },
      { key: "apiKey", label: "API key", secret: true, required: true },
      {
        key: "signingSecret",
        label: "Signing secret",
        secret: true,
        required: true,
        placeholder: "whsec_...",
      },
      {
        key: "allowedMarkets",
        label: "Allowed markets",
        required: true,
        defaultValue: "EEA, BR, TR",
        placeholder: "EEA, BR, TR",
      },
    ],
  },
  whatsapp: {
    label: "WhatsApp (Meta)",
    fields: [
      { key: "accessToken", label: "Access token", secret: true, required: true },
      { key: "phoneNumberId", label: "Phone number ID", required: true },
      { key: "appSecret", label: "App secret", secret: true, required: true },
      { key: "verifyToken", label: "Verify token", secret: true, required: true },
    ],
  },
  linq: {
    label: "iMessage & SMS (Linq)",
    fields: [
      { key: "phoneNumber", label: "Phone number", required: true, placeholder: "+15550008888" },
      { key: "apiKey", label: "API key", secret: true, required: true },
      {
        key: "signingSecret",
        label: "Signing secret",
        secret: true,
        required: true,
        placeholder: "whsec_...",
      },
    ],
  },
  sendblue: {
    label: "iMessage & SMS (Sendblue)",
    fields: [
      { key: "phoneNumber", label: "Phone number", required: true, placeholder: "+15550008888" },
      { key: "apiKeyId", label: "API key ID", required: true },
      { key: "apiSecret", label: "API secret", secret: true, required: true },
      { key: "signingSecret", label: "Signing secret", secret: true, required: true },
    ],
  },
  lark: {
    label: "Feishu / Lark",
    fields: [
      { key: "appId", label: "App ID", required: true },
      { key: "appSecret", label: "App secret", secret: true, required: true },
      { key: "verificationToken", label: "Verification token", secret: true, required: true },
      { key: "encryptKey", label: "Encrypt key", secret: true },
      {
        key: "domain",
        label: "Region",
        defaultValue: "feishu",
        options: [
          { value: "feishu", label: "Feishu (China)" },
          { value: "lark", label: "Lark (International)" },
        ],
      },
    ],
  },
};

export function DeploymentMessagingSection({ onChanged }: { onChanged: () => Promise<void> }) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const deploymentOptions = queries.messaging.deployment.list.queryOptions();
  const deploymentQuery = useQuery(deploymentOptions);
  const [editing, setEditing] = useState<DeploymentMessagingProvider | null>(null);

  if (!deploymentQuery.data?.available) return null;
  const providers = deploymentQuery.data.providers;

  async function refreshAll() {
    await Promise.all([fetchFresh(queryClient, deploymentOptions), onChanged()]);
  }

  async function toggleEnabled(provider: DeploymentMessagingProvider) {
    try {
      await rpc.messaging.deployment.setEnabled({
        provider: provider.provider,
        enabled: !provider.enabled,
      });
      toast.success(provider.enabled ? t`Paused` : t`Enabled`);
      await refreshAll();
    } catch (error) {
      toast.error(errorText(error, t`Couldn't update messaging settings`));
    }
  }

  async function removeProvider(provider: DeploymentMessagingProvider) {
    try {
      await rpc.messaging.deployment.remove({ provider: provider.provider });
      toast.success(t`Removed`);
      await refreshAll();
    } catch (error) {
      toast.error(errorText(error, t`Couldn't remove messaging settings`));
    }
  }

  function statusDetail(provider: DeploymentMessagingProvider): string | undefined {
    if (!provider.configured) return undefined;
    const state =
      provider.source === "environment" ? t`Environment` : provider.enabled ? t`Active` : t`Paused`;
    return [provider.address, state].filter(Boolean).join(", ");
  }

  return (
    <section data-testid="deployment-messaging-settings">
      <SectionHeading variant="label">
        <Trans>Server chat apps</Trans>
      </SectionHeading>
      <p className="mt-1 text-body-sm text-muted-foreground">
        <Trans>
          Saved encrypted in the database and applied immediately without restarting the server.
        </Trans>
      </p>
      <SettingsGroup className="mt-3">
        {providers.map((provider) => {
          const meta = PROVIDER_META[provider.provider];
          const label = meta?.label ?? provider.provider;
          const detail = statusDetail(provider);
          return (
            <SettingsRow
              key={provider.provider}
              label={
                <>
                  <p>{label}</p>
                  {detail ? (
                    <p className="mt-0.5 text-body-sm text-muted-foreground">{detail}</p>
                  ) : null}
                </>
              }
              control={
                provider.configured ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          size="icon"
                          variant="ghost"
                          className="text-muted-foreground"
                          aria-label={t`Options for ${label}`}
                        />
                      }
                    >
                      <EllipsisIcon />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-auto min-w-44">
                      <DropdownMenuItem onClick={() => setEditing(provider)}>
                        <Trans>Edit credentials</Trans>
                      </DropdownMenuItem>
                      {provider.source === "database" ? (
                        <>
                          <DropdownMenuItem onClick={() => void toggleEnabled(provider)}>
                            {provider.enabled ? <Trans>Pause</Trans> : <Trans>Enable</Trans>}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() => void removeProvider(provider)}
                          >
                            <Trans>Remove</Trans>
                          </DropdownMenuItem>
                        </>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <Button size="sm" variant="secondary" onClick={() => setEditing(provider)}>
                    <Trans>Set up</Trans>
                  </Button>
                )
              }
            />
          );
        })}
      </SettingsGroup>
      <DeploymentMessagingDialog
        provider={editing}
        onClose={() => setEditing(null)}
        onSaved={refreshAll}
      />
    </section>
  );
}

function DeploymentMessagingDialog({
  provider,
  onClose,
  onSaved,
}: {
  provider: DeploymentMessagingProvider | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { t } = useLingui();
  const [copied, copy] = useCopyText();
  const idPrefix = useId();
  const meta = provider ? PROVIDER_META[provider.provider] : undefined;
  const [values, setValues] = useState<Record<string, string>>({});

  const open = Boolean(provider && meta);

  const saveConfig = useSave({
    save: (input: { provider: string; config: Record<string, unknown> }, client) =>
      client.messaging.deployment.save(input),
    onSaved: async () => {
      toast.success(t`Saved`);
      setValues({});
      await onSaved();
      onClose();
    },
    failed: t`Couldn't save messaging settings`,
  });

  function fieldValue(spec: FieldSpec): string {
    return values[spec.key] ?? spec.defaultValue ?? "";
  }

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!provider || !meta || saveConfig.pending) return;
    const config: Record<string, unknown> = { enabled: true };
    for (const spec of meta.fields) {
      const value = fieldValue(spec).trim();
      if (value) config[spec.key] = value;
    }
    saveConfig.run({
      provider: provider.provider,
      config,
    });
  }

  const canSave =
    Boolean(meta) &&
    meta!.fields.every((spec) => !spec.required || fieldValue(spec).trim().length > 0);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setValues({});
          onClose();
        }
      }}
    >
      <DialogContent className="max-w-md">
        {provider && meta ? (
          <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
            <DialogHeader>
              <DialogTitle>
                <Trans>Set up {meta.label}</Trans>
              </DialogTitle>
              <DialogDescription>
                <Trans>Encrypted in the database and active right away.</Trans>
              </DialogDescription>
            </DialogHeader>

            <Field>
              <FieldLabel htmlFor={`${idPrefix}-webhook`}>
                <Trans>Webhook URL</Trans>
              </FieldLabel>
              <div className="flex items-center gap-2">
                <Input
                  id={`${idPrefix}-webhook`}
                  value={provider.webhookUrl}
                  readOnly
                  className="font-mono text-body-sm"
                />
                <Button
                  type="button"
                  size="icon"
                  variant="secondary"
                  aria-label={t`Copy webhook URL`}
                  onClick={() => void copy(provider.webhookUrl)}
                >
                  {copied ? <CheckIcon className="size-4" /> : <CopyIcon className="size-4" />}
                </Button>
              </div>
              <FieldDescription>
                <Trans>Point your {meta.label} webhook to this address.</Trans>
              </FieldDescription>
            </Field>

            {meta.fields.map((spec) => (
              <Field key={spec.key}>
                <FieldLabel htmlFor={`${idPrefix}-${spec.key}`}>{spec.label}</FieldLabel>
                {spec.options ? (
                  <OptionSelect
                    id={`${idPrefix}-${spec.key}`}
                    value={fieldValue(spec) || null}
                    onValueChange={(value) =>
                      setValues((current) => ({ ...current, [spec.key]: value }))
                    }
                    options={spec.options}
                  />
                ) : (
                  <Input
                    id={`${idPrefix}-${spec.key}`}
                    type={spec.secret ? "password" : "text"}
                    value={fieldValue(spec)}
                    onChange={(event) =>
                      setValues((current) => ({ ...current, [spec.key]: event.target.value }))
                    }
                    placeholder={spec.placeholder}
                    autoComplete="off"
                    required={spec.required}
                  />
                )}
              </Field>
            ))}

            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setValues({});
                  onClose();
                }}
                disabled={saveConfig.pending}
              >
                <Trans>Cancel</Trans>
              </Button>
              <Button type="submit" disabled={!canSave || saveConfig.pending}>
                {saveConfig.pending ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
              </Button>
            </DialogFooter>
          </form>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
