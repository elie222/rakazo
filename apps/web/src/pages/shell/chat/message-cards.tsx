import { Trans, useLingui } from "@lingui/react/macro";
import { mcpApprovalSetup, useAppConnectAccount } from "@rakazo/chat-ui/hooks";
import { useLinkPrompt } from "@rakazo/chat-ui/web";
import type { BotAvatarSet, McpServer, MessageBlock } from "@rakazo/contracts";
import type { ChildBotBlock } from "@rakazo/core";
import {
  appConnectedInput,
  appConnectRequest,
  appConnectState,
  mcpAppLogo,
  mcpPresetForBlock,
  mcpPresetFormState,
  mcpPresetInstallInput,
  mcpPresetLogo,
  mcpPresetSite,
  waitForDeviceFlow,
  waitForSignIn,
} from "@rakazo/core";
import {
  BotAvatar,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  FormActions,
  Input,
  resolvePersonaColorDef,
} from "@rakazo/ui-web";
import { Disclosure } from "@rakazo/ui-web/components/ui/disclosure";
import { useQuery } from "@tanstack/react-query";
import { UserRound, X } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { BuiCard, SuccessPop } from "../../../components/ai/primitives";
import { ErrorNotice } from "../../../components/ErrorNotice";
import { AppLogo } from "../../../components/integrations/AppLogo";
import { OptionRow } from "../../../components/messages/OptionRow";
import { useCopyText } from "../../../lib/copy-text";
import { connectMcpEndpoint, connectMcpOauth } from "../../../lib/integrations/mcp-connect";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { chartViewport } from "../../../lib/pages/chart-viewport";
import { useArtifactImageLoad } from "../../../lib/pages/use-artifact-image";
import { importChunk } from "../../../lib/platform/preload-recovery";
import { queryClient, useSave, useSpaceQueries } from "../../../lib/query/query";
import { useBoundSpaceId, useSpaceRpc } from "../../../lib/query/space-rpc";
import type { ErrorDetails } from "../../../lib/query/user-error";
import { errorDetails, errorText } from "../../../lib/query/user-error";
import { useEventListener } from "../../../lib/use-event-listener";
import { useNearViewport } from "../../../lib/use-near-viewport";
import { galleryImageKey, ImageLightbox, ImageLoadFailure, useOpenImage } from "./image-gallery";

const LazyMcpOAuthClientSetup = lazy(() =>
  importChunk(() => import("../../../components/integrations/McpOAuthClientSetup")).then((mod) => ({
    default: mod.McpOAuthClientSetup,
  })),
);

export function ChoiceCard({
  botId,
  block,
  onBotChanged,
}: {
  botId: string;
  block: Extract<MessageBlock, { kind: "choice" }>;
  onBotChanged: () => Promise<void>;
}) {
  const { t } = useLingui();
  const [locallyDismissed, setLocallyDismissed] = useState(false);
  const dismissed = locallyDismissed || block.answerId === "_dismissed";
  const answer = useSave({
    save: (input: { optionId: string } | { dismiss: true }, rpc) =>
      "optionId" in input
        ? rpc.onboarding.choose({ botId, optionId: input.optionId })
        : rpc.onboarding.dismissFocus({ botId }),
    // An answered card takes no second answer; the thread brings the answer back.
    closesScreen: true,
    onSaved: async (_saved, input) => {
      if ("optionId" in input) return onBotChanged();
      setLocallyDismissed(true);
      void onBotChanged().catch(() => undefined);
    },
  });
  const pending = answer.pending;
  const error = answer.error
    ? errorText(
        answer.error,
        answer.input && "optionId" in answer.input
          ? t`Could not save this choice`
          : t`Could not dismiss`,
      )
    : null;

  if (dismissed) return null;

  return (
    <div className="flex justify-start">
      <BuiCard className="relative w-[420px] max-w-full px-[18px] py-[14px]">
        {!block.answerId ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t`Dismiss`}
            disabled={pending}
            onClick={() => answer.run({ dismiss: true })}
            className="absolute end-2 top-2 text-muted-foreground"
          >
            <X size={16} strokeWidth={1.8} />
          </Button>
        ) : null}
        <div className="pe-8 text-body-lg text-foreground/90">
          <OnboardingFocusQuestion question={block.question} />
        </div>
        {block.subtitle ? (
          <div className="mt-0.5 text-body-sm text-foreground/75">{block.subtitle}</div>
        ) : null}
        <div className="mt-2.5 space-y-0.5">
          {block.options.map((option) => (
            <OptionRow
              key={option.id}
              letter={option.letter}
              selected={block.answerId ? block.answerId === option.id : undefined}
              disabled={Boolean(block.answerId) || pending}
              onClick={() => answer.run({ optionId: option.id })}
            >
              <OnboardingFocusOptionLabel
                id={option.id}
                label={option.label}
                question={block.question}
              />
            </OptionRow>
          ))}
        </div>
        {error ? <p className="mt-2 text-label text-destructive">{error}</p> : null}
      </BuiCard>
    </div>
  );
}

const FOCUS_QUESTION = "What do you want me on first?";

/** First-run Chief focus card: API stores English; UI locale catalogs translate it. */
function OnboardingFocusQuestion({ question }: { question: string }) {
  if (question === FOCUS_QUESTION) {
    return <Trans>What do you want me on first?</Trans>;
  }
  return question;
}

function OnboardingFocusOptionLabel({
  id,
  label,
  question,
}: {
  id: string;
  label: string;
  question: string;
}) {
  if (question !== FOCUS_QUESTION) return label;
  switch (id) {
    case "day":
      return <Trans>Day-to-day work</Trans>;
    case "inbox":
      return <Trans>Inbox & email</Trans>;
    case "research":
      return <Trans>Research & writing</Trans>;
    case "everything":
      return <Trans>A bit of everything</Trans>;
    default:
      return label;
  }
}

function ConnectionCard({
  name,
  title,
  subtitle,
  logo,
  site,
  action,
  children,
  testId,
}: {
  name: string;
  title: string;
  subtitle: React.ReactNode;
  logo?: string | null;
  site?: string | null;
  action: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
}) {
  const { t } = useLingui();
  return (
    <BuiCard
      role="group"
      data-testid={testId}
      aria-label={t`${name} connection`}
      className="w-[440px] min-w-0 max-w-full px-4 py-3.5"
    >
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2.5">
        <div className="flex min-w-[min(100%,12rem)] flex-1 items-center gap-3.5">
          <AppLogo name={name} logo={logo} site={site} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-body-lg font-medium text-foreground">{title}</span>
            <span className="block text-body-sm text-muted-foreground [overflow-wrap:anywhere]">
              {subtitle}
            </span>
          </span>
        </div>
        {action ? <div className="ms-auto shrink-0">{action}</div> : null}
      </div>
      {children}
    </BuiCard>
  );
}

export function AppConnectCard({
  botId,
  threadId,
  messageId,
  block,
}: {
  botId: string;
  threadId: string;
  messageId?: string;
  block: Extract<MessageBlock, { kind: "app_connect" }>;
}) {
  const { t } = useLingui();
  const [busy, setBusy] = useState(false);
  const [localStatus, setLocalStatus] = useState<"pending" | "connected">(block.status);
  const preset = mcpPresetForBlock(block);
  const [endpointUrl, setEndpointUrl] = useState(preset?.defaultUrl ?? "");
  const [token, setToken] = useState("");
  const {
    authMode: presetAuthMode,
    hasDeviceFlow,
    needsUrl,
    needsToken,
    needsForm,
    endpoint,
    canSubmit,
  } = mcpPresetFormState(preset, { endpointUrl, token });
  const [devicePrompt, setDevicePrompt] = useState<{
    userCode: string;
    verificationUri: string;
  } | null>(null);
  const queries = useSpaceQueries();
  const accountServers = useQuery(
    queries.mcp.servers.list.queryOptions({
      enabled: Boolean(block.accountServerId || block.accountParentId),
    }),
    queryClient,
  );
  const {
    appCard,
    accountName,
    setAccountName,
    accountId,
    loadingParent,
    retryParent,
    existing,
    connected,
    accountTitle,
    adding,
    canEdit,
    showAccountActions,
    missingName,
    toggleAccount,
    oauthSetupServer,
    setOauthSetupServer,
    accountRequest,
  } = useAppConnectAccount(block, endpoint, threadId, messageId, accountServers, botId);
  const [copiedCode, copyCode] = useCopyText();
  const [error, setError] = useState<string | null>(null);
  const connectionAttempt = useRef<AbortController | null>(null);
  const readOnReturn = useRef<(() => void) | null>(null);
  const rpc = useSpaceRpc();
  const spaceId = useBoundSpaceId();
  const connections = useQuery(
    queries.connections.list.queryOptions({ enabled: Boolean(block.organizationConnectionId) }),
    queryClient,
  ).data;
  const { canAuthorize, status } = appConnectState(block, connections, localStatus);
  useEffect(() => () => connectionAttempt.current?.abort(), []);
  useEventListener(window, "focus", () => readOnReturn.current?.());

  async function finishConnect() {
    setLocalStatus("connected");
    setToken("");
    setDevicePrompt(null);
    setOauthSetupServer(null);
    if (appCard) return;
    await rpc.onboarding
      .appConnected(appConnectedInput(botId, threadId, block, messageId))
      .catch(() => undefined);
  }

  async function authorize(editClient = false, useExisting = false) {
    if (!canAuthorize) return;
    if (preset && !canSubmit) return;
    connectionAttempt.current?.abort();
    const controller = new AbortController();
    connectionAttempt.current = controller;
    setBusy(true);
    setError(null);
    try {
      if (preset) {
        if (hasDeviceFlow) {
          const started = await rpc.capabilities.deviceFlow.begin(
            { presetId: preset.id },
            { signal: controller.signal },
          );
          if (controller.signal.aborted) return;
          setDevicePrompt({
            userCode: started.userCode,
            verificationUri: started.verificationUri,
          });
          copyCode(started.userCode);
          window.open(started.verificationUri, "_blank", "noopener,noreferrer");
          const result = await waitForDeviceFlow(
            started.sessionToken,
            (input) => rpc.capabilities.deviceFlow.poll(input, { signal: controller.signal }),
            {
              signal: controller.signal,
              intervalSeconds: started.interval,
              expiresInSeconds: started.expiresIn,
              whenBack: (read) => {
                readOnReturn.current = read;
                return () => {
                  if (readOnReturn.current === read) readOnReturn.current = null;
                };
              },
            },
          );
          if (controller.signal.aborted) return;
          if (result.status === "connected") {
            await finishConnect();
          } else {
            setDevicePrompt(null);
            if (result.status === "expired") setError(t`Sign-in expired. Try again.`);
            else if (result.status === "denied") setError(t`Sign-in cancelled. Try again.`);
          }
          return;
        }
        if (presetAuthMode === "oauth") {
          const result = await connectMcpEndpoint({
            name: preset.name,
            endpoint,
            botId,
            spaceId,
            signal: controller.signal,
            onSlow: () => setBusy(false),
            ...accountRequest(editClient, controller.signal, useExisting),
          });
          if (controller.signal.aborted) return;
          if (result === "connected" || result === "already_connected") await finishConnect();
          else if (result === "authorization_not_requested")
            setError(t`This server did not request browser authorization.`);

          return;
        }
        await rpc.capabilities.install(
          mcpPresetInstallInput({ ...preset, url: endpoint }, needsToken ? token : undefined),
        );
        if (controller.signal.aborted) return;
        await finishConnect();
        return;
      }
      const request = appConnectRequest(block);
      const started =
        request.procedure === "connections/reconnectOrganization"
          ? await rpc.connections.reconnectOrganization(request.input)
          : await rpc.connections.begin(request.input);
      if (started.authorizationUrl) {
        window.open(started.authorizationUrl, "rakazo-app-connect", "popup,width=560,height=720");
      }
      const result = await waitForSignIn(
        started.connectionId,
        (input) => rpc.connections.complete(input, { signal: controller.signal }),
        {
          signal: controller.signal,
          onSlow: () => setBusy(false),
          whenBack: (read) => {
            readOnReturn.current = read;
            return () => {
              if (readOnReturn.current === read) readOnReturn.current = null;
            };
          },
        },
      );
      if (result.status === "connected") {
        await finishConnect();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setError(errorText(error, t`Could not authorize this app`));
      }
    } finally {
      if (connectionAttempt.current === controller) {
        connectionAttempt.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <ConnectionCard
      name={block.name}
      logo={block.logo}
      site={preset?.site}
      title={accountTitle ?? block.name}
      subtitle={block.organizationConnectionId ? <Trans>Organization</Trans> : block.description}
      action={
        status === "connected" ? (
          <SuccessPop label={t`Connected`} />
        ) : needsForm || oauthSetupServer || existing ? null : canAuthorize && retryParent ? (
          <Button onClick={retryParent}>
            <Trans>Retry loading accounts</Trans>
          </Button>
        ) : canAuthorize ? (
          <Button disabled={busy || loadingParent || missingName} onClick={() => void authorize()}>
            {busy
              ? t`Waiting…`
              : adding
                ? t`Add account`
                : block.organizationConnectionId
                  ? t`Reconnect`
                  : block.accountParentId
                    ? t`Sign in`
                    : t`Connect`}
          </Button>
        ) : (
          <span className="text-body-sm text-muted-foreground">
            <Trans>Needs sign-in</Trans>
          </span>
        )
      }
    >
      {status !== "connected" && !loadingParent && showAccountActions ? (
        <div className="mt-3 space-y-2">
          {connected.map((row) => (
            <div key={row.id} className="flex items-center justify-between gap-2 text-body-sm">
              <span className="truncate">{row.name}</span>
              {row === existing ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void authorize(false, true)}
                >
                  <Trans>Use existing</Trans>
                </Button>
              ) : (
                <SuccessPop label={t`Connected`} />
              )}
            </div>
          ))}
          {canEdit && !existing ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void authorize(true)}
            >
              <Trans>Edit OAuth client</Trans>
            </Button>
          ) : null}
          {adding ? (
            <Input
              aria-label={t`Account name`}
              placeholder={existing ? t`Account name (optional)` : t`Account name`}
              maxLength={60}
              value={accountName ?? ""}
              disabled={busy}
              onChange={(event) => setAccountName(event.target.value)}
            />
          ) : null}
          {existing ? (
            <>
              <Button className="w-full" disabled={busy} onClick={() => void authorize()}>
                {busy ? t`Waiting…` : t`Add another account`}
              </Button>
              {canEdit ? (
                <Disclosure
                  summary={<Trans>Advanced</Trans>}
                  summaryClassName="flex items-center gap-1 text-body-sm text-muted-foreground"
                >
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void authorize(true)}
                  >
                    <Trans>Edit OAuth client</Trans>
                  </Button>
                </Disclosure>
              ) : null}
            </>
          ) : null}
          {!accountId && !existing ? (
            <Button variant="secondary" size="sm" disabled={busy} onClick={toggleAccount}>
              {accountName === null ? t`Add another` : t`Cancel`}
            </Button>
          ) : null}
        </div>
      ) : null}
      {status !== "connected" && devicePrompt ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/60 px-3 py-2">
          <code className="font-mono text-body-lg font-medium tracking-wider text-foreground">
            {devicePrompt.userCode}
          </code>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => copyCode(devicePrompt.userCode)}
            >
              {copiedCode ? t`Copied` : t`Copy`}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() =>
                window.open(devicePrompt.verificationUri, "_blank", "noopener,noreferrer")
              }
            >
              <Trans>Open</Trans>
            </Button>
          </div>
        </div>
      ) : null}
      {status !== "connected" && oauthSetupServer && canAuthorize ? (
        <Suspense fallback={null}>
          <LazyMcpOAuthClientSetup
            server={oauthSetupServer}
            botId={botId}
            card={appCard}
            onSaved={finishConnect}
            onCancel={() => setOauthSetupServer(null)}
          />
        </Suspense>
      ) : null}
      {status !== "connected" && needsForm && !oauthSetupServer && canAuthorize ? (
        <form
          className="mt-3 space-y-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            void authorize();
          }}
        >
          {needsUrl ? (
            <Input
              type="url"
              aria-label={t`Server URL`}
              placeholder={preset?.urlPlaceholder ?? "https://example.com/mcp"}
              value={endpointUrl}
              onChange={(event) => setEndpointUrl(event.target.value)}
              disabled={busy}
            />
          ) : null}
          {needsToken ? (
            <Input
              type="password"
              autoComplete="new-password"
              aria-label={
                preset?.kind === "api"
                  ? t`API key`
                  : preset?.credentialHelpUrl
                    ? t`Personal access token`
                    : t`Bearer token`
              }
              placeholder={
                preset?.kind === "api"
                  ? t`API key`
                  : preset?.credentialHelpUrl
                    ? t`Personal access token`
                    : t`Bearer token`
              }
              value={token}
              onChange={(event) => setToken(event.target.value)}
              disabled={busy}
            />
          ) : null}
          {preset?.connectHint ? (
            <p className="text-body-sm text-muted-foreground">{preset.connectHint}</p>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {needsToken && preset?.credentialHelpUrl ? (
              <a
                href={preset.credentialHelpUrl}
                target="_blank"
                rel="noreferrer"
                className="text-body-sm text-muted-foreground underline underline-offset-2 hover:text-foreground"
              >
                {preset.kind === "api" ? (
                  <Trans>Get your API key</Trans>
                ) : (
                  <Trans>Create a personal access token</Trans>
                )}
              </a>
            ) : (
              <span />
            )}
            <Button type="submit" disabled={busy || !canSubmit}>
              {busy ? t`Connecting…` : t`Connect`}
            </Button>
          </div>
        </form>
      ) : null}
      {error ? <p className="mt-2 text-label text-destructive">{error}</p> : null}
    </ConnectionCard>
  );
}

function ChartCanvas({
  spec,
  data,
  width,
  height,
}: {
  spec: Record<string, unknown>;
  data: unknown[];
  width: number;
  height?: number;
}) {
  const { t } = useLingui();
  const ref = useRef<HTMLDivElement>(null);
  const linkDialog = useLinkPrompt(ref);
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState<{
    title?: string;
    swatches: { label: string; color: string }[];
  }>({ swatches: [] });
  useEffect(() => {
    let cancelled = false;
    // Plot loads lazily so threads without charts never pay for the library.
    void (async () => {
      try {
        const { buildPlotParts, interactivePlotSpec } = await importChunk(
          () => import("@rakazo/core/plot"),
        );
        if (cancelled || !ref.current) return;
        const parts = buildPlotParts(interactivePlotSpec(spec), data, document, { width, height });
        setMeta({ title: parts.title, swatches: parts.swatches });
        setError(null);
        ref.current.replaceChildren(parts.plotted);
      } catch (err) {
        if (!cancelled) setError(errorText(err, t`Could not render chart`));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [spec, data, width, height, t]);
  if (error)
    return (
      <div className="text-body-sm text-destructive">
        <Trans>Chart failed to render: {error}</Trans>
      </div>
    );
  return (
    <div className="text-foreground/75">
      {meta.title ? (
        <div className="mb-1 text-body-lg font-semibold text-foreground">{meta.title}</div>
      ) : null}
      {meta.swatches.length > 0 ? (
        <div className="mb-2 flex flex-wrap gap-x-3 gap-y-1">
          {meta.swatches.map((swatch) => (
            <span
              key={swatch.label}
              className="flex items-center gap-1.5 text-label text-muted-foreground"
            >
              {/* Series colours are data-driven and intentionally distinct. */}
              <span
                className="h-[10px] w-[10px] rounded-[3px]"
                style={{ background: swatch.color }}
              />
              {swatch.label}
            </span>
          ))}
        </div>
      ) : null}
      <div ref={ref} className="overflow-hidden [contain:paint] [&_svg]:max-w-full" />
      {linkDialog}
    </div>
  );
}

type McpApprovalState = "pending" | "connecting" | "connected" | "dismissed";

/** Approval card for an agent-created MCP server: the user completes browser
 * OAuth (or confirms no authorization is needed) without leaving the chat.
 * The decision persists on the block, so the card keeps showing it after the
 * thread remounts. */
export function McpApprovalCard({
  botId,
  threadId,
  messageId,
  block,
}: {
  botId: string | undefined;
  threadId: string | undefined;
  messageId?: string;
  block: Extract<MessageBlock, { kind: "mcp_approval" }>;
}) {
  const { t } = useLingui();
  const client = useSpaceRpc();
  const spaceId = useBoundSpaceId();
  const { name, serverId, transport, endpoint, needsOAuth, status: savedStatus } = block;
  const [localStatus, setLocalStatus] = useState<McpApprovalState>("pending");
  const [error, setError] = useState<ErrorDetails | null>(null);
  const [busy, setBusy] = useState(false);
  // A removal repaints the block to pending. Drop an in-session connected
  // override so the card does not keep the old decision.
  useEffect(() => {
    if (savedStatus === "connected" || savedStatus === "dismissed") return;
    setLocalStatus((current) =>
      current === "connected" || current === "dismissed" ? "pending" : current,
    );
  }, [savedStatus]);
  // Blocks saved before the status field existed have none and count as pending.
  const state =
    savedStatus === "connected" || savedStatus === "dismissed" ? savedStatus : localStatus;

  const [setup, setSetup] = useState<McpServer | null>(null);
  const card = botId && threadId && messageId ? { botId, threadId, messageId } : undefined;

  async function authorize(signedIn = false) {
    if (!botId || busy) {
      if (!botId) setError(errorDetails(t`This server cannot be assigned without a bot.`));
      return;
    }
    setBusy(true);
    setLocalStatus("connecting");
    setError(null);
    try {
      if (needsOAuth && !signedIn) {
        try {
          const result = await connectMcpOauth(serverId, spaceId, card);
          if (result === "cancelled") {
            setLocalStatus("pending");
            return;
          }
        } catch (err) {
          setSetup(await mcpApprovalSetup(err, block, () => client.mcp.servers.list()));
          setLocalStatus("pending");
          return;
        }
      }
      setSetup(null);
      await client.mcp.assignments.approve({ botId, serverId, threadId, messageId });
      setLocalStatus("connected");
    } catch (err) {
      setError(errorDetails(err, t`Could not approve this server`));
      setLocalStatus("pending");
    } finally {
      setBusy(false);
    }
  }

  async function dismiss() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (botId) {
        await client.mcp.assignments.dismiss({ botId, serverId, threadId, messageId });
      }
      setLocalStatus("dismissed");
    } catch (err) {
      setLocalStatus("pending");
      setError(errorDetails(err, t`Could not dismiss this server`));
    } finally {
      setBusy(false);
    }
  }

  const summary = endpoint ?? `stdio (${transport})`;
  const logo = mcpAppLogo(endpoint ?? null) ?? mcpPresetLogo(endpoint) ?? null;
  const site = mcpPresetSite(endpoint) ?? endpoint;
  return (
    <ConnectionCard
      name={name}
      title={name}
      logo={logo}
      site={site}
      subtitle={summary}
      testId="mcp-approval-card"
      action={state === "connected" ? <SuccessPop label={t`Connected`} /> : null}
    >
      {state === "pending" && setup ? (
        <Suspense fallback={null}>
          <LazyMcpOAuthClientSetup
            server={setup}
            card={card}
            onSaved={() => authorize(true)}
            onCancel={() => setSetup(null)}
          />
        </Suspense>
      ) : null}
      {error ? (
        <div className="mt-2">
          <ErrorNotice error={error} />
        </div>
      ) : null}
      {state !== "connected" && state !== "dismissed" && !setup ? (
        <FormActions className="mt-3">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void dismiss()}>
            <Trans>Not now</Trans>
          </Button>
          <Button type="button" disabled={busy} onClick={() => void authorize()}>
            {busy ? t`Waiting…` : t`Connect`}
          </Button>
        </FormActions>
      ) : null}
      {state === "dismissed" ? (
        <p className="mt-2 text-body-sm text-muted-foreground">
          <Trans>Dismissed. Reconnect anytime from MCP settings.</Trans>
        </p>
      ) : null}
    </ConnectionCard>
  );
}

export function ChartBlockView({
  name,
  spec,
  data,
}: {
  name: string;
  spec: Record<string, unknown>;
  data: unknown[];
}) {
  const { t } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const measureViewport = () =>
    setViewport({ width: window.innerWidth, height: window.innerHeight });
  useEffect(() => {
    if (expanded) measureViewport();
  }, [expanded]);
  useEventListener(expanded ? window : null, "resize", measureViewport);
  const expandedViewport = chartViewport(viewport.width, viewport.height);
  return (
    <>
      <div className="group relative w-[552px] max-w-full rounded-2xl bg-muted p-4">
        <ChartCanvas spec={spec} data={data} width={520} />
        <Button
          variant="outline"
          size="xs"
          onClick={() => setExpanded(true)}
          className="absolute end-3 top-3 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
        >
          <Trans>Expand</Trans>
        </Button>
      </div>
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent
          showCloseButton={false}
          className="max-h-[92vh] w-[min(1320px,94vw)] max-w-none overflow-auto p-8 pointer-fine:max-h-[calc(100%-5rem)] sm:max-w-none"
        >
          <div className="flex items-center justify-between">
            <DialogTitle className="text-body-sm font-normal text-muted-foreground">
              {name}
            </DialogTitle>
            <DialogClose
              aria-label={t`Close chart`}
              render={<Button variant="ghost" size="icon-sm" />}
            >
              <X />
            </DialogClose>
          </div>
          <ChartCanvas
            spec={spec}
            data={data}
            width={expandedViewport.width}
            height={expandedViewport.height}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

export function ArtifactImage({
  target,
  artifactId,
  name,
  threadId,
  messageId,
}: {
  target: ArtifactTarget;
  artifactId: string;
  name: string;
  /** The chat and the message the picture is shown in, where it is part of one. */
  threadId?: string;
  messageId?: string;
}) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const visible = useNearViewport(container);
  const { src, failed, onError, retry } = useArtifactImageLoad(target, artifactId, visible);
  const openImage = useOpenImage();

  return (
    <div ref={container}>
      {src ? (
        <button
          type="button"
          data-message-attachment
          onClick={() => {
            if (openImage) openImage({ artifactId, name, target, threadId, messageId });
            else setOpen(true);
          }}
          className="block max-w-[240px] overflow-hidden rounded-2xl"
        >
          <img src={src} alt={name} onError={onError} className="max-h-48 w-full object-cover" />
        </button>
      ) : failed ? (
        <ImageLoadFailure
          name={name}
          onRetry={retry}
          className="h-48 w-60 max-w-full rounded-2xl"
        />
      ) : (
        // As tall as the picture can get, so its arrival cannot push the newest message out of view.
        <div className="flex h-48 w-60 max-w-full items-end rounded-2xl bg-muted p-2 text-label break-words text-muted-foreground">
          {name}
        </div>
      )}
      {src && open && !openImage ? (
        <ImageLightbox
          images={[{ artifactId, name, target }]}
          selectedKey={galleryImageKey({ artifactId, name, target })}
          onSelect={() => undefined}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}

/** A bot named inline in its color. A deleted, archived, or missing bot keeps only its name. */
export function BotMention({
  block,
  color,
  avatarSet,
  onOpenBot,
}: {
  block: ChildBotBlock;
  color: string | undefined;
  avatarSet?: BotAvatarSet;
  onOpenBot: (botId: string) => void;
}) {
  const live = block.status === "created" && color;
  const name = (
    <span
      dir="auto"
      className="font-medium"
      style={live ? { color: resolvePersonaColorDef(block.botId, color).hex } : undefined}
    >
      {block.name}
    </span>
  );
  if (!live) {
    return (
      <span data-testid="bot-mention" className="inline-flex items-baseline gap-1.5">
        <UserRound className="size-4 self-center text-muted-foreground" aria-hidden="true" />
        {name}
      </span>
    );
  }
  return (
    <button
      type="button"
      data-testid="bot-mention"
      onClick={() => onOpenBot(block.botId)}
      className="-mx-1 inline-flex items-baseline gap-1.5 rounded-md px-1 transition-colors hover:bg-accent"
    >
      <span className="self-center">
        <BotAvatar avatarSet={avatarSet} color={color} identity={block.botId} size={18} />
      </span>
      {name}
    </button>
  );
}
