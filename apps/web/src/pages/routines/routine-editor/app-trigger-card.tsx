import { Trans, useLingui } from "@lingui/react/macro";
import { POPULAR_TRIGGER_APPS } from "@rakazo/core";
import {
  Button,
  Field,
  FieldLabel,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from "@rakazo/ui-web";
import { Plug, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Notice } from "../../../components/Notice";
import { withSpaceHeaders } from "../../../lib/query/rpc";
import type { AppTriggerDraft } from "../../../lib/routines/routine-draft";
import { useEventListener } from "../../../lib/use-event-listener";

type AppTriggerTypeInfo = {
  provider?: string;
  app: string;
  event: string;
  label: string;
  description?: string;
  configSchema?: Record<string, unknown>;
};

type AppTriggerProviderInfo = {
  id: string;
  name: string;
  capabilities: { oauth: boolean; renewable: boolean; apps: string[] };
  triggers: AppTriggerTypeInfo[];
};

type AppTriggerAccountInfo = {
  id: string;
  provider: string;
  app: string;
  externalAccountId: string;
  label: string;
};

type AppTriggerCatalog = {
  providers: AppTriggerProviderInfo[];
  accounts: AppTriggerAccountInfo[];
  dynamicTriggers: Record<string, AppTriggerTypeInfo[]>;
  loadingTriggers: Record<string, boolean>;
  connecting: string | null;
  error: string | null;
  connect: (providerId: string) => Promise<void>;
  loadTriggers: (providerId: string, app: string) => void;
};

type ConfigSchemaField = {
  name: string;
  label: string;
  type: string;
  description?: string;
  required: boolean;
};

function schemaKey(providerId: string, app: string): string {
  return `${providerId}:${app.toLowerCase()}`;
}

function humanizeFieldName(name: string): string {
  const spaced = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase() : name;
}

function parseConfigSchema(schema: Record<string, unknown> | undefined): ConfigSchemaField[] {
  if (!schema || typeof schema !== "object") return [];
  const rawProps = schema.properties;
  if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return [];
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const fields: ConfigSchemaField[] = [];
  for (const [name, rawDef] of Object.entries(rawProps as Record<string, unknown>)) {
    if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
    const def = rawDef as Record<string, unknown>;
    const type = typeof def.type === "string" ? def.type : "string";
    if (type === "object" || type === "array") continue;
    fields.push({
      name,
      label:
        typeof def.title === "string" && def.title.trim()
          ? def.title.trim()
          : humanizeFieldName(name),
      type,
      description:
        typeof def.description === "string" && def.description.trim()
          ? def.description.trim()
          : undefined,
      required: required.has(name),
    });
  }
  return fields.sort((a, b) => Number(b.required) - Number(a.required));
}

export function useAppTriggerCatalog(enabled: boolean): AppTriggerCatalog {
  const [providers, setProviders] = useState<AppTriggerProviderInfo[]>([]);
  const [accounts, setAccounts] = useState<AppTriggerAccountInfo[]>([]);
  const [dynamicTriggers, setDynamicTriggers] = useState<Record<string, AppTriggerTypeInfo[]>>({});
  const [loadingTriggers, setLoadingTriggers] = useState<Record<string, boolean>>({});
  const [connecting, setConnecting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fetchedKeys = useRef(new Set<string>());

  const refreshAccounts = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/triggers/accounts", {
        credentials: "include",
        headers: withSpaceHeaders(),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { accounts?: AppTriggerAccountInfo[] };
      setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
    } catch {
      // Keep current accounts if refresh fails.
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void (async () => {
      try {
        const headers = withSpaceHeaders();
        const [provRes, accRes] = await Promise.all([
          fetch("/api/v1/triggers/providers", { credentials: "include", headers }),
          fetch("/api/v1/triggers/accounts", { credentials: "include", headers }),
        ]);
        if (!active) return;
        if (provRes.ok) {
          const data = (await provRes.json()) as { providers?: AppTriggerProviderInfo[] };
          setProviders(Array.isArray(data.providers) ? data.providers : []);
        }
        if (accRes.ok) {
          const data = (await accRes.json()) as { accounts?: AppTriggerAccountInfo[] };
          setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
        }
      } catch {
        // Leave catalog empty when trigger routes are unavailable.
      }
    })();
    return () => {
      active = false;
    };
  }, [enabled]);

  useEventListener(enabled ? window : null, "message", (event: MessageEvent) => {
    if (event.origin !== window.location.origin) return;
    if ((event.data as { type?: string } | null)?.type === "rakazo:app-trigger-connected") {
      void refreshAccounts();
    }
  });

  useEventListener(enabled ? window : null, "focus", () => {
    void refreshAccounts();
  });

  const loadTriggers = useCallback((providerId: string, app: string) => {
    const cleanProvider = providerId.trim();
    const cleanApp = app.trim().toLowerCase();
    if (!cleanProvider || !cleanApp) return;
    const key = schemaKey(cleanProvider, cleanApp);
    if (fetchedKeys.current.has(key)) return;
    fetchedKeys.current.add(key);
    setLoadingTriggers((prev) => ({ ...prev, [key]: true }));
    void (async () => {
      try {
        const params = new URLSearchParams({ provider: cleanProvider, app: cleanApp });
        const res = await fetch(`/api/v1/triggers/types?${params}`, {
          credentials: "include",
          headers: withSpaceHeaders(),
        });
        if (!res.ok) {
          fetchedKeys.current.delete(key);
          return;
        }
        const data = (await res.json()) as { triggers?: AppTriggerTypeInfo[] };
        const triggers = Array.isArray(data.triggers) ? data.triggers : [];
        if (triggers.length === 0) {
          fetchedKeys.current.delete(key);
          return;
        }
        setDynamicTriggers((prev) => ({
          ...prev,
          [key]: triggers,
        }));
      } catch {
        fetchedKeys.current.delete(key);
      } finally {
        setLoadingTriggers((prev) => ({ ...prev, [key]: false }));
      }
    })();
  }, []);

  const connect = useCallback(async (providerId: string) => {
    setConnecting(providerId);
    setError(null);
    try {
      const response = await fetch(
        `/api/v1/triggers/oauth/${encodeURIComponent(providerId)}/begin`,
        {
          method: "POST",
          credentials: "include",
          headers: withSpaceHeaders(),
        },
      );
      if (!response.ok) {
        setError("Could not start account connection.");
        return;
      }
      const data = (await response.json()) as { authorizationUrl?: string };
      if (data.authorizationUrl) {
        const popup = window.open(
          data.authorizationUrl,
          "rakazo-app-trigger-oauth",
          "popup,width=560,height=700",
        );
        if (!popup) {
          setError("Allow pop-ups to connect an account without losing your edits.");
        }
      }
    } catch {
      setError("Could not start account connection.");
    } finally {
      setConnecting(null);
    }
  }, []);

  return {
    providers,
    accounts,
    dynamicTriggers,
    loadingTriggers,
    connecting,
    error,
    connect,
    loadTriggers,
  };
}

export function defaultAppTriggerDraft(catalog: AppTriggerCatalog): AppTriggerDraft {
  const firstAccount = catalog.accounts[0];
  if (firstAccount) {
    const provider = catalog.providers.find((p) => p.id === firstAccount.provider);
    const dynamic = catalog.dynamicTriggers[schemaKey(firstAccount.provider, firstAccount.app)];
    const firstTrigger =
      provider?.triggers.find((tr) => tr.app === firstAccount.app) ?? dynamic?.[0];
    return {
      provider: firstAccount.provider,
      app: firstAccount.app,
      event: firstTrigger?.event ?? "",
      accountId: firstAccount.id,
    };
  }
  const firstProvider = catalog.providers[0];
  const firstTrigger = firstProvider?.triggers[0];
  return {
    provider: firstProvider?.id ?? "",
    app: firstTrigger?.app ?? firstProvider?.capabilities.apps[0] ?? "",
    event: firstTrigger?.event ?? "",
    accountId: "",
  };
}

export function AppTriggerCard({
  value,
  catalog,
  idPrefix,
  onChange,
  onRemove,
  onConnectApps,
}: {
  value: AppTriggerDraft;
  catalog: AppTriggerCatalog;
  idPrefix: string;
  onChange: (next: AppTriggerDraft) => void;
  onRemove: () => void;
  /** Opens the shared Connect Apps flow for multi-app trigger providers. */
  onConnectApps?: () => void;
}) {
  const { t } = useLingui();
  const selectedAccount = catalog.accounts.find((a) => a.id === value.accountId);
  const providerId = selectedAccount?.provider ?? value.provider;
  const appSlug = selectedAccount?.app ?? value.app;
  const selectedProvider = catalog.providers.find((p) => p.id === providerId);

  useEffect(() => {
    if (providerId && appSlug) {
      catalog.loadTriggers(providerId, appSlug);
    }
  }, [providerId, appSlug, catalog.loadTriggers]);

  const staticTriggers = selectedProvider?.triggers ?? [];
  const dynamicKey = providerId && appSlug ? schemaKey(providerId, appSlug) : "";
  const dynamicList = dynamicKey ? (catalog.dynamicTriggers[dynamicKey] ?? []) : [];
  const triggers = dynamicList.length > 0 ? dynamicList : staticTriggers;
  const loadingEvents = Boolean(dynamicKey && catalog.loadingTriggers[dynamicKey]);
  const selectedTrigger = triggers.find((tr) => tr.event === value.event);
  const configFields = parseConfigSchema(selectedTrigger?.configSchema);

  const connectedApps = new Set(catalog.accounts.map((a) => a.app.toLowerCase()));
  const oauthProviders = catalog.providers.filter((p) => p.capabilities.oauth);
  const oauthAppSet = new Set(
    oauthProviders.flatMap((p) => p.capabilities.apps.map((a) => a.toLowerCase())),
  );
  const hasCatalogProvider = catalog.providers.some((p) => !p.capabilities.oauth);

  const connectButtons: Array<{
    key: string;
    label: string;
    disabled?: boolean;
    onClick: () => void;
  }> = [];

  for (const provider of oauthProviders) {
    const providerApps = provider.capabilities.apps.map((a) => a.toLowerCase());
    if (providerApps.length > 0 && providerApps.every((a) => connectedApps.has(a))) continue;
    connectButtons.push({
      key: `oauth:${provider.id}`,
      label: provider.name,
      disabled: catalog.connecting === provider.id,
      onClick: () => void catalog.connect(provider.id),
    });
  }

  if (hasCatalogProvider && onConnectApps) {
    for (const popular of POPULAR_TRIGGER_APPS) {
      if (connectedApps.has(popular.app) || oauthAppSet.has(popular.app)) continue;
      connectButtons.push({
        key: `app:${popular.app}`,
        label: popular.label,
        onClick: onConnectApps,
      });
    }
  }

  function updateConfigField(name: string, nextVal: unknown) {
    const nextConfig: Record<string, unknown> = { ...(value.config ?? {}) };
    if (nextVal === "" || nextVal === undefined || nextVal === null) {
      delete nextConfig[name];
    } else {
      nextConfig[name] = nextVal;
    }
    onChange({
      ...value,
      config: Object.keys(nextConfig).length > 0 ? nextConfig : undefined,
    });
  }

  return (
    <div className="rounded-xl border border-border p-3">
      <div className="flex items-center gap-2.5 px-0.5">
        <Plug size={16} strokeWidth={1.6} className="text-muted-foreground" aria-hidden />
        <span className="flex-1 text-body-lg text-foreground">
          <Trans>App event</Trans>
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t`Remove app event`}
          onClick={onRemove}
          className="text-muted-foreground"
        >
          <X />
        </Button>
      </div>

      {catalog.accounts.length > 0 ? (
        <div className="mt-2.5 space-y-2.5">
          <Field>
            <FieldLabel htmlFor={`${idPrefix}-account`} className="font-normal">
              <Trans>Account</Trans>
            </FieldLabel>
            <Select
              value={value.accountId}
              onValueChange={(accountId) => {
                if (!accountId) return;
                const account = catalog.accounts.find((a) => a.id === accountId);
                if (!account) return;
                const provider = catalog.providers.find((p) => p.id === account.provider);
                const cached = catalog.dynamicTriggers[schemaKey(account.provider, account.app)];
                const firstTrigger =
                  provider?.triggers.find((tr) => tr.app === account.app) ?? cached?.[0];
                catalog.loadTriggers(account.provider, account.app);
                onChange({
                  ...value,
                  provider: account.provider,
                  app: account.app,
                  accountId: account.id,
                  event: firstTrigger?.event ?? "",
                  config: undefined,
                });
              }}
            >
              <SelectTrigger id={`${idPrefix}-account`}>
                <SelectValue placeholder={t`Choose account`} />
              </SelectTrigger>
              <SelectContent>
                {catalog.accounts.map((account) => (
                  <SelectItem key={account.id} value={account.id}>
                    {account.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field>
            <FieldLabel htmlFor={`${idPrefix}-event`} className="font-normal">
              <Trans>Event</Trans>
            </FieldLabel>
            {triggers.length > 0 ? (
              <Select
                value={value.event}
                onValueChange={(event) => {
                  if (!event) return;
                  const match = triggers.find((tr) => tr.event === event);
                  onChange({
                    ...value,
                    event,
                    ...(match ? { app: match.app } : {}),
                    config: undefined,
                  });
                }}
              >
                <SelectTrigger id={`${idPrefix}-event`}>
                  <SelectValue placeholder={t`Choose event`} />
                </SelectTrigger>
                <SelectContent>
                  {triggers.map((trigger) => (
                    <SelectItem key={trigger.event} value={trigger.event}>
                      {trigger.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Input
                id={`${idPrefix}-event`}
                value={value.event}
                placeholder={loadingEvents ? t`Loading events…` : t`Event name`}
                onChange={(e) => onChange({ ...value, event: e.target.value })}
              />
            )}
          </Field>

          {configFields.map((field) => {
            const fieldId = `${idPrefix}-cfg-${field.name}`;
            const rawVal = value.config?.[field.name];
            if (field.type === "boolean") {
              return (
                <Field key={field.name} orientation="horizontal">
                  <FieldLabel htmlFor={fieldId} className="font-normal">
                    {field.label}
                  </FieldLabel>
                  <Switch
                    id={fieldId}
                    checked={Boolean(rawVal)}
                    onCheckedChange={(checked) => updateConfigField(field.name, checked)}
                  />
                </Field>
              );
            }
            return (
              <Field key={field.name}>
                <FieldLabel htmlFor={fieldId} className="font-normal">
                  {field.label}
                </FieldLabel>
                <Input
                  id={fieldId}
                  type={field.type === "integer" || field.type === "number" ? "number" : "text"}
                  value={rawVal === undefined || rawVal === null ? "" : String(rawVal)}
                  placeholder={field.description}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (field.type === "integer" || field.type === "number") {
                      updateConfigField(field.name, next === "" ? "" : Number(next));
                    } else {
                      updateConfigField(field.name, next);
                    }
                  }}
                />
              </Field>
            );
          })}

          {connectButtons.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {connectButtons.map((btn) => (
                <Button
                  key={btn.key}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={btn.disabled}
                  onClick={btn.onClick}
                >
                  <Trans>Connect {btn.label}</Trans>
                </Button>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="mt-2.5 space-y-2">
          {connectButtons.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {connectButtons.map((btn) => (
                <Button
                  key={btn.key}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={btn.disabled}
                  onClick={btn.onClick}
                >
                  <Trans>Connect {btn.label}</Trans>
                </Button>
              ))}
            </div>
          ) : (
            <p className="px-0.5 text-body-sm text-muted-foreground">
              <Trans>No app accounts connected yet.</Trans>
            </p>
          )}
        </div>
      )}

      {catalog.error ? (
        <Notice tone="error" className="mt-2">
          {catalog.error}
        </Notice>
      ) : null}
    </div>
  );
}
