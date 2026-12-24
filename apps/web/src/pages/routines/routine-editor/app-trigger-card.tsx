import { Trans, useLingui } from "@lingui/react/macro";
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
} from "@rakazo/ui-web";
import { Plug, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Notice } from "../../../components/Notice";
import { withSpaceHeaders } from "../../../lib/query/rpc";
import type { AppTriggerDraft } from "../../../lib/routines/routine-draft";
import { useEventListener } from "../../../lib/use-event-listener";

type AppTriggerProviderInfo = {
  id: string;
  name: string;
  capabilities: { oauth: boolean; renewable: boolean; apps: string[] };
  triggers: Array<{ app: string; event: string; label: string }>;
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
  connecting: string | null;
  error: string | null;
  connect: (providerId: string) => Promise<void>;
};

export function useAppTriggerCatalog(enabled: boolean): AppTriggerCatalog {
  const [providers, setProviders] = useState<AppTriggerProviderInfo[]>([]);
  const [accounts, setAccounts] = useState<AppTriggerAccountInfo[]>([]);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  return { providers, accounts, connecting, error, connect };
}

export function defaultAppTriggerDraft(catalog: AppTriggerCatalog): AppTriggerDraft {
  const firstAccount = catalog.accounts[0];
  if (firstAccount) {
    const provider = catalog.providers.find((p) => p.id === firstAccount.provider);
    const firstTrigger = provider?.triggers.find((tr) => tr.app === firstAccount.app);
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
}: {
  value: AppTriggerDraft;
  catalog: AppTriggerCatalog;
  idPrefix: string;
  onChange: (next: AppTriggerDraft) => void;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  const selectedAccount = catalog.accounts.find((a) => a.id === value.accountId);
  const selectedProvider = catalog.providers.find(
    (p) => p.id === (selectedAccount?.provider ?? value.provider),
  );
  const triggers = selectedProvider?.triggers ?? [];
  const oauthProviders = catalog.providers.filter((p) => p.capabilities.oauth);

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
                const firstTrigger = provider?.triggers.find((tr) => tr.app === account.app);
                onChange({
                  ...value,
                  provider: account.provider,
                  app: account.app,
                  accountId: account.id,
                  event: firstTrigger?.event ?? value.event,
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
                  onChange({ ...value, event, ...(match ? { app: match.app } : {}) });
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
                placeholder={t`Event name`}
                onChange={(e) => onChange({ ...value, event: e.target.value })}
              />
            )}
          </Field>

          {oauthProviders.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {oauthProviders.map((provider) => (
                <Button
                  key={provider.id}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={catalog.connecting === provider.id}
                  onClick={() => void catalog.connect(provider.id)}
                >
                  <Trans>Connect {provider.name}</Trans>
                </Button>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="mt-2.5 space-y-2">
          {oauthProviders.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {oauthProviders.map((provider) => (
                <Button
                  key={provider.id}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={catalog.connecting === provider.id}
                  onClick={() => void catalog.connect(provider.id)}
                >
                  <Trans>Connect {provider.name}</Trans>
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
