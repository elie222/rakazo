import { Trans, useLingui } from "@lingui/react/macro";
import type { Connection, ConnectionCatalogItem } from "@rakazo/contracts";
import {
  catalogItemKey,
  connectCatalogItem,
  isCatalogItemConnected,
  isGoogleOnboardingSlug,
  nextOnboardingApp,
  pickOnboardingApps,
} from "@rakazo/core";
import { onboardingAppSubtitles } from "@rakazo/i18n/onboarding-apps";
import { Button, cn, Input, SectionHeading } from "@rakazo/ui-web";
import { Check, Loader2, Plus, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Notice } from "../../components/Notice";
import { rpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { ConnectorIcon } from "../plugins/parts";

export function AppsStep({
  catalog,
  connections,
  onConnected,
  onContinue,
}: {
  catalog: ConnectionCatalogItem[];
  connections: Connection[];
  onConnected: (item: ConnectionCatalogItem, row?: Connection) => void;
  onContinue: () => void;
}) {
  const { t } = useLingui();
  const subtitles = onboardingAppSubtitles();
  const [connectingKey, setConnectingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingNotice, setPendingNotice] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [query, setQuery] = useState("");
  const attemptRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => attemptRef.current?.abort();
  }, []);

  const featured = useMemo(() => pickOnboardingApps(catalog, connections), [catalog, connections]);
  const featuredKeys = useMemo(
    () => new Set(featured.map((entry) => catalogItemKey(entry.item))),
    [featured],
  );
  const nextApp = useMemo(() => nextOnboardingApp(featured), [featured]);
  const connectedItems = useMemo(
    () => catalog.filter((item) => isCatalogItemConnected(connections, item)),
    [catalog, connections],
  );
  const extraCatalog = useMemo(() => {
    const rest = catalog.filter((item) => !item.chatApp && !featuredKeys.has(catalogItemKey(item)));
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return rest.slice(0, 20);
    return rest
      .filter(
        (item) =>
          item.name.toLowerCase().includes(trimmed) || item.slug.toLowerCase().includes(trimmed),
      )
      .slice(0, 20);
  }, [catalog, featuredKeys, query]);

  async function connectApp(item: ConnectionCatalogItem) {
    const key = catalogItemKey(item);
    attemptRef.current?.abort();
    const controller = new AbortController();
    attemptRef.current = controller;
    setConnectingKey(key);
    setError(null);
    setPendingNotice(null);
    try {
      const result = await connectCatalogItem(item, connections, {
        begin: (input) => rpc.connections.begin(input),
        complete: (input) => rpc.connections.complete(input),
        openUrl: (url) => window.open(url, "rakazo-plugin-connect", "noopener,noreferrer"),
        // Without a sign-in to wait for, the tap already connected it, whatever was tapped next.
        signal: item.noAuth ? new AbortController().signal : controller.signal,
      });
      if (result.status === "connected") {
        onConnected(item, result.row);
      } else if (result.status === "pending" && !controller.signal.aborted) {
        setPendingNotice(
          t`Finish signing in to ${item.name} in the browser window, then try again or continue.`,
        );
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(errorText(err, t`Could not connect ${item.name}`));
      }
    } finally {
      if (attemptRef.current === controller) {
        attemptRef.current = null;
        setConnectingKey(null);
      }
    }
  }

  const connectingNext = Boolean(nextApp && connectingKey === catalogItemKey(nextApp.item));
  const showGoogleHint = Boolean(nextApp && isGoogleOnboardingSlug(nextApp.slug));

  return (
    <div data-testid="onboarding-apps-step">
      <SectionHeading variant="heading" className="text-display font-medium">
        <Trans>Connect your apps</Trans>
      </SectionHeading>

      <ul className="mt-5 space-y-2">
        {featured.map((entry) => {
          const key = catalogItemKey(entry.item);
          const isConnecting = connectingKey === key;
          return (
            <li key={key}>
              <button
                type="button"
                disabled={entry.connected || isConnecting}
                onClick={() => void connectApp(entry.item)}
                className={cn(
                  "flex w-full items-center gap-3 rounded-xl border px-3.5 py-3 text-start transition-colors",
                  entry.connected
                    ? "cursor-default border-success/30 bg-success/5"
                    : "border-border bg-card hover:bg-accent/60",
                )}
              >
                <ConnectorIcon name={entry.item.name} logo={entry.item.logo} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body font-medium text-foreground">
                    {entry.item.name}
                  </span>
                  <span className="block truncate text-body-sm text-muted-foreground">
                    {subtitles[entry.slug]}
                  </span>
                </span>
                {entry.connected ? (
                  <span className="flex shrink-0 items-center gap-1.5 text-body-sm font-medium text-success">
                    <Check aria-hidden="true" className="size-4" />
                    <Trans>Connected</Trans>
                  </span>
                ) : isConnecting ? (
                  <Loader2
                    aria-hidden="true"
                    className="size-4 shrink-0 animate-spin text-muted-foreground"
                  />
                ) : (
                  <Plus aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                )}
              </button>
            </li>
          );
        })}
      </ul>

      {catalog.length > featured.length ? (
        <div className="mt-3">
          <button
            type="button"
            onClick={() => setShowAll((open) => !open)}
            className="text-body-sm text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground"
          >
            {showAll ? <Trans>Hide full list</Trans> : <Trans>See the full list</Trans>}
          </button>

          {showAll ? (
            <div className="mt-3 rounded-xl border border-border bg-card p-3">
              <div className="relative">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t`Search integrations`}
                  aria-label={t`Search integrations`}
                  className="ps-8"
                />
              </div>
              <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto">
                {extraCatalog.map((item) => {
                  const key = catalogItemKey(item);
                  const connected = isCatalogItemConnected(connections, item);
                  const isConnecting = connectingKey === key;
                  return (
                    <li key={key}>
                      <button
                        type="button"
                        disabled={connected || isConnecting}
                        onClick={() => void connectApp(item)}
                        className={cn(
                          "flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-start text-body-sm transition-colors",
                          connected
                            ? "cursor-default text-muted-foreground"
                            : "text-foreground hover:bg-accent",
                        )}
                      >
                        <ConnectorIcon name={item.name} logo={item.logo} />
                        <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
                        {connected ? (
                          <Check aria-hidden="true" className="size-4 shrink-0 text-success" />
                        ) : isConnecting ? (
                          <Loader2
                            aria-hidden="true"
                            className="size-4 shrink-0 animate-spin text-muted-foreground"
                          />
                        ) : (
                          <Plus
                            aria-hidden="true"
                            className="size-4 shrink-0 text-muted-foreground"
                          />
                        )}
                      </button>
                    </li>
                  );
                })}
                {extraCatalog.length === 0 ? (
                  <li className="py-3 text-center text-body-sm text-muted-foreground">
                    <Trans>No matching integrations</Trans>
                  </li>
                ) : null}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <Notice tone="error" className="mt-4">
          {error}
        </Notice>
      ) : null}
      {pendingNotice ? (
        <p className="mt-4 text-body-sm text-muted-foreground">{pendingNotice}</p>
      ) : null}

      <div className="mt-6 space-y-2.5">
        {showGoogleHint ? (
          <p className="text-center text-body-sm text-muted-foreground">
            <Trans>When Google asks, check “Select all”.</Trans>
          </p>
        ) : null}
        {nextApp ? (
          <>
            <Button
              type="button"
              size="lg"
              className="w-full"
              disabled={connectingNext}
              onClick={() => void connectApp(nextApp.item)}
            >
              {connectingNext ? (
                <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              ) : null}
              {t`Connect ${nextApp.item.name}`}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              className="w-full"
              onClick={onContinue}
            >
              {connectedItems.length > 0 ? <Trans>Continue</Trans> : <Trans>Not now</Trans>}
            </Button>
          </>
        ) : (
          <Button type="button" size="lg" className="w-full" onClick={onContinue}>
            <Trans>Continue</Trans>
          </Button>
        )}
      </div>
    </div>
  );
}
