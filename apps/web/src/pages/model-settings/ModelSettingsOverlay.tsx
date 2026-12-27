import { Trans, useLingui } from "@lingui/react/macro";
import type { ModelSignInCancelReason, SettingsScope } from "@rakazo/contracts";
import {
  connectedModelLabel,
  modelConnectionNames,
  modelRoleChoiceKey,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  savedCompatibleEndpointMatches,
} from "@rakazo/contracts";
import {
  catalogEntryFor,
  connectionModels,
  connectionServesModel,
  isFirstModelConnection,
  popularModelProvidersFirst,
} from "@rakazo/core";
import { localizeModelEntry, moreModelsSection } from "@rakazo/i18n/model-provider";
import { responseTimeoutLabel } from "@rakazo/i18n/models/response-timeout";
import { Button, Disclosure, FormActions, SectionHeading, Spinner } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Unplug, X } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { StarterCreditRecoveryButton } from "../../components/models/StarterCreditRecoveryButton";
import { Notice } from "../../components/Notice";
import { OverlayDialog } from "../../components/OverlayDialog";
import { SettingsPageHeader } from "../../components/settings/SettingsPageHeader";
import { SettingsCard, SettingsGroup, SettingsRow } from "../../components/settings/SettingsRows";
import type { ModelCredential } from "../../lib/models/model-auth";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { CompatibleModelFields } from "./compatible-model-fields";
import { CompatibleKeyInput, ConnectionControls } from "./connection-controls";
import type { ModelRoleConnectIntent } from "./ModelRoleSettings";
import { ModelRoleSettings, useModelRole } from "./ModelRoleSettings";
import { MediaModelSettings, useMediaModels } from "./media-model-settings";
import { ModelSettingsPanel } from "./model-settings-panel";
import { ModelsInUse } from "./models-in-use";
import { ProviderPage } from "./provider-page";
import { ConnectionNameField, ProvidersSection } from "./providers-section";
import { ResponseTimeoutSelect } from "./response-timeout-select";
import type { ConnectableProvider } from "./role-model-picker";
import { SpaceBotsModelButton } from "./space-bots-model";
import { useModelSettings } from "./use-model-settings";

/** A connection's page, or a model's, with where its Back returns. */
type SettingsPage =
  | { kind: "provider"; credentialId: string }
  | { kind: "model"; credentialId: string; modelId: string; back: SettingsPage | null };

/** The account-wide timeout, inherited by every connection and model that sets none. */
function AccountResponseTimeoutRow({ value }: { value: number | null }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const save = useSave({
    failed: t`Could not save response timeout`,
    save: (minutes: number | null, client) =>
      client.preferences.update({ modelResponseTimeoutMinutes: minutes }),
    write: (saved, _input, set) => set(queries.me.queryKey(), () => saved),
    stale: [queries.me.key()],
  });
  return (
    <SettingsGroup className="mb-8" data-testid="account-response-timeout">
      <SettingsRow
        label={responseTimeoutLabel()}
        control={
          <ResponseTimeoutSelect value={value} onChange={save.run} disabled={save.pending} />
        }
      />
    </SettingsGroup>
  );
}

export function ModelSettingsOverlay({
  onClose,
  embedded = false,
  scope,
  initialProvider,
  onClearInitialProvider,
}: {
  onClose: () => void;
  /** Render the content only, inside the shared Settings shell's scroller. */
  embedded?: boolean;
  /**
   * The account's models, or the bound Space's own when it overrides them. Connections are
   * account-wide, so a Space shows only its role lists.
   */
  scope: SettingsScope;
  /** Opens on this provider's setup form, or its expired connection, once the catalog loads. */
  initialProvider?: string | null;
  /** Clears `initialProvider` from the URL once it has been consumed. */
  onClearInitialProvider?: () => void;
}) {
  const { t } = useLingui();
  const model = useModelSettings(onClose, scope);
  const {
    baseUrl,
    busy,
    catalog,
    cancelOAuthAttempt,
    confirmDisconnect,
    connectKey,
    credential,
    credentialByProvider,
    credentials,
    disconnectCredential,
    disconnectName,
    disconnectPreviewLoading,
    disconnectWarning,
    endpointPresets,
    error,
    groups,
    handleClose,
    hostCredentialSource,
    intentRef,
    isOpenAiCompatible,
    loading,
    me,
    pending,
    provider,
    refresh,
    refreshed,
    selected,
    selectedConnectionName,
    selectedProviderName,
    setConfirmDisconnect,
    settingsDirty,
  } = model;
  // Where a new connection's form opens: under a role's list, or at the end of Providers.
  // The rest of the page stays where it was.
  const [connectionAt, setConnectionAt] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panelRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [connectionAt]);
  // A connection's or a model's own page, opened in place of the lists.
  const [page, setPage] = useState<SettingsPage | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    pageRef.current?.scrollIntoView?.({ block: "start" });
  }, [page]);

  // Adding another account is open to every provider, connected or not.
  const allProviders = popularModelProvidersFirst<ConnectableProvider>(
    [
      ...groups.map((group) => ({
        id: group.id,
        name: group.name,
        ...(group.entries[0]?.auth ? { auth: group.entries[0].auth } : {}),
      })),
      ...(groups.some((group) => group.id === OPENAI_COMPATIBLE_PROVIDER_ID)
        ? endpointPresets.map((preset) => ({
            id: OPENAI_COMPATIBLE_PROVIDER_ID,
            name: preset.name,
            baseUrl: preset.baseUrl,
          }))
        : []),
    ],
    (entry) => entry.id,
    (entry) => entry.name,
  );
  const providers = allProviders.filter((entry) =>
    entry.baseUrl
      ? !savedCompatibleEndpointMatches(
          credentialByProvider.get(OPENAI_COMPATIBLE_PROVIDER_ID)?.baseUrl ?? "",
          entry.baseUrl,
        )
      : !credentialByProvider.has(entry.id),
  );
  const connectionName = (entry: ModelCredential) => {
    const group = groups.find((item) => item.id === entry.provider);
    return modelConnectionNames(
      localizeModelEntry(group?.entries[0] ?? { provider: entry.provider }),
      entry,
      credentials,
    ).connectionName;
  };
  const providerLabel = (id: string) =>
    credentialByProvider.get(id)?.endpointName ??
    groups.find((group) => group.id === id)?.name ??
    id;
  // The approval model only judges actions in Auto, so it shows only then. A Space may
  // inherit Approvals from the account, so its page asks for whichever copy applies there.
  const queries = useSpaceQueries();
  const approvalMode = useQuery(
    queries.autoReview.get.queryOptions({ input: scope === "account" ? { scope } : {} }),
  ).data?.mode;
  const [moreModelsOpen, setMoreModelsOpen] = useState(false);
  const [moreModelsMounted, setMoreModelsMounted] = useState(false);
  const handleMoreModelsOpenChange = (open: boolean) => {
    setMoreModelsOpen(open);
    if (open) setMoreModelsMounted(true);
  };
  const mainRole = useModelRole(me, scope, "main");
  const firstConnection = isFirstModelConnection(
    scope,
    me?.needsModel || me?.starterCredits,
    credentials.length,
  );
  const mainChoice = mainRole?.primary ?? mainRole?.deploymentPrimary ?? null;
  const connectionIds = credentials.map((credential) => credential.id);
  const mainModelKey = mainChoice ? modelRoleChoiceKey(mainChoice) : undefined;
  const { data: mediaModels } = useMediaModels({
    userId: me?.userId,
    spaceId: me?.spaceId,
    scope,
    connectionIds,
    mainModelKey,
    enabled: Boolean(me && !firstConnection),
  });
  const { mainSeesImages, hasMoreModels, moreModelSummary } = moreModelsSection(
    mainRole,
    mediaModels,
  );
  // Keep an open inline connection form in place until it closes, even if Main's vision changes.
  const promoteComputerModel = !mainSeesImages || (connectionAt === "computer" && !moreModelsOpen);

  // A hosted preset shares the compatible provider id with a saved local server.
  const connected = Boolean(
    credential &&
      (!isOpenAiCompatible || savedCompatibleEndpointMatches(baseUrl, credential.baseUrl)),
  );

  /** Opens a connection by id, or connects a new one for the provider. */
  function openConnection(
    next: ConnectableProvider,
    intent: ModelRoleConnectIntent | null,
    credentialId: string | null,
    at: string,
  ) {
    setPage(null);
    model.chooseProvider(next.id, next.baseUrl, credentialId);
    intentRef.current = {
      makeDefault: intent?.makeDefault ?? false,
      onConnected: async (choice) => {
        setConnectionAt(null);
        intentRef.current = null;
        await intent?.onConnected(choice);
      },
    };
    setConnectionAt(at);
  }

  const appliedInitialProvider = useRef<string | null>(null);
  const openConnectionRef = useRef(openConnection);
  openConnectionRef.current = openConnection;
  const openProviderRef = useRef(openProvider);
  openProviderRef.current = openProvider;
  useEffect(() => {
    if (!initialProvider) {
      appliedInitialProvider.current = null;
      return;
    }
    if (loading || appliedInitialProvider.current === initialProvider) return;
    if (credentialByProvider.has(initialProvider)) {
      if (!refreshed) return;
      appliedInitialProvider.current = initialProvider;
      const matching = credentials.filter((entry) => entry.provider === initialProvider);
      const attention =
        matching.find((entry) => entry.reconnectRequired) ??
        matching
          .filter(
            (entry): entry is typeof entry & { signInExpiresAt: string } =>
              typeof entry.signInExpiresAt === "string",
          )
          .sort((left, right) => left.signInExpiresAt.localeCompare(right.signInExpiresAt))[0];
      if (attention) openProviderRef.current(attention.id);
      onClearInitialProvider?.();
      return;
    }
    const target = allProviders.find((entry) => entry.id === initialProvider);
    if (!target) return;
    appliedInitialProvider.current = initialProvider;
    openConnectionRef.current(
      target,
      firstConnection ? { makeDefault: true, onConnected: async () => undefined } : null,
      null,
      firstConnection ? "main" : "providers:add",
    );
    onClearInitialProvider?.();
  }, [
    allProviders,
    credentialByProvider,
    credentials,
    firstConnection,
    initialProvider,
    loading,
    onClearInitialProvider,
    refreshed,
  ]);

  // A form's failure goes with it; left behind, it would show at the top of the lists.
  function closeConnection(reason: ModelSignInCancelReason = "left") {
    cancelOAuthAttempt(reason);
    intentRef.current = null;
    setConnectionAt(null);
    model.leaveForm();
  }

  function openProvider(credentialId: string) {
    const target = credentials.find((entry) => entry.id === credentialId);
    if (!target) return;
    closeConnection("replaced");
    model.chooseProvider(target.provider, undefined, target.id);
    setPage({ kind: "provider", credentialId });
  }

  function openModel(credentialId: string, modelId: string, back: SettingsPage | null) {
    closeConnection("replaced");
    setPage({ kind: "model", credentialId, modelId, back });
  }

  const providerModels = (entry: ModelCredential) => connectionModels(entry, catalog);

  const catalogEntry = (provider: string, modelId: string) =>
    catalogEntryFor(catalog, provider, modelId);

  // Always the last thing on a connection's page.
  const connectionFooter =
    connected && credential ? (
      <FormActions
        className="mt-8 border-t border-border pt-4"
        destructive={
          <Button
            type="button"
            variant="destructive-secondary"
            size="sm"
            disabled={busy}
            onClick={() => setConfirmDisconnect(true)}
          >
            <Unplug data-icon="inline-start" />
            {pending === "disconnect" ? <Trans>Disconnecting…</Trans> : <Trans>Disconnect</Trans>}
          </Button>
        }
      >
        <ConnectionNameField key={credential.id} credential={credential} disabled={busy} />
      </FormActions>
    ) : null;

  const connection = selected ? (
    isOpenAiCompatible ? (
      <>
        <CompatibleModelFields {...model} keyField={<CompatibleKeyInput {...model} />} />
        <FormActions className="mt-3">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy || !model.openAiCompatibleReady}
            onClick={() => void connectKey()}
          >
            {pending === "connect" ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
          </Button>
        </FormActions>
      </>
    ) : credential ? (
      <>
        <ConnectionControls {...model} />
        {settingsDirty ? (
          <FormActions className="mt-4">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void connectKey({ settingsOnly: true })}
            >
              {pending === "settings" ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
            </Button>
          </FormActions>
        ) : null}
      </>
    ) : (
      <>
        {provider === me?.hostCredentialProvider ? (
          <p className="mb-5 text-body-sm leading-[1.5] text-muted-foreground">
            <Trans>
              Uses this server's own {hostCredentialSource} credentials to access{" "}
              {selectedProviderName}.
            </Trans>
          </p>
        ) : null}
        <ConnectionControls {...model} />
      </>
    )
  ) : null;

  // Under its own Providers row the row is the heading, so the form sits there unframed.
  const panelFrame = ({
    framed,
    testId,
    title,
    onClose,
    children,
  }: {
    framed: boolean;
    testId: string;
    title: ReactNode;
    onClose: () => void;
    children: ReactNode;
  }) => {
    const inner = (
      <>
        <div className={framed ? "mb-3 flex items-center justify-between gap-3" : "sr-only"}>
          <SectionHeading
            as="h4"
            data-testid={`${testId}-title`}
            className="flex min-w-0 items-baseline gap-2"
          >
            {title}
          </SectionHeading>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="-me-1.5 shrink-0 text-muted-foreground"
            aria-label={t`Close`}
            tabIndex={framed ? undefined : -1}
            onClick={onClose}
          >
            <X />
          </Button>
        </div>
        {children}
      </>
    );
    return (
      <div ref={panelRef} className={framed ? "mt-3" : "pt-1"} data-testid={testId}>
        {framed ? <SettingsCard>{inner}</SettingsCard> : inner}
      </div>
    );
  };

  const panelFor = (framed: boolean) =>
    panelFrame({
      framed,
      testId: "model-connection",
      title: (
        <span className="truncate">
          {connected ? selectedConnectionName : <Trans>Connect {selectedProviderName}</Trans>}
        </span>
      ),
      onClose: () => closeConnection(),
      children: (
        <>
          {connectionPanel}
          {connectionFooter}
        </>
      ),
    });

  const connectionPanel = (
    <>
      {error ? (
        <Notice tone="error" className="mb-4">
          {error}
          {firstConnection && me?.starterCredits && !busy ? (
            <StarterCreditRecoveryButton className="ml-2" onClick={handleClose} />
          ) : null}
        </Notice>
      ) : null}
      {/* Edits made while a save is in flight would be replaced by what it saved. */}
      <fieldset className="contents" disabled={pending === "connect" || pending === "settings"}>
        {connection}
      </fieldset>
    </>
  );

  const computerModelSection = me ? (
    <ModelRoleSettings
      userId={me.userId}
      spaceId={me.spaceId}
      scope={scope}
      credentials={credentials}
      modelRole="computer"
      title={t`Computer-use model`}
      defaultLabel={
        mainSeesImages ? t`Same as main model` : t`Choose a model that can see the screen`
      }
      providers={providers}
      providerLabel={providerLabel}
      onConnect={(next, intent) => openConnection(next, intent, null, "computer")}
      onManage={(_id, credentialId) => openProvider(credentialId)}
      onManageModel={(choice) => openModel(choice.credentialId, choice.modelId, null)}
      panel={connectionAt === "computer" ? panelFor(true) : null}
    />
  ) : null;

  const content = (
    <>
      {error && !connectionAt ? (
        <Notice tone="error" className="mb-4">
          {error}
        </Notice>
      ) : null}
      {me && !loading ? (
        <>
          <ModelRoleSettings
            userId={me.userId}
            spaceId={me.spaceId}
            scope={scope}
            credentials={credentials}
            title={t`Main model`}
            hideHeading={firstConnection}
            defaultLabel={firstConnection ? t`Connect a model` : t`Choose a model`}
            providers={providers}
            providerLabel={providerLabel}
            onConnect={(next, intent) => openConnection(next, intent, null, "main")}
            onManage={(_id, credentialId) => openProvider(credentialId)}
            onManageModel={(choice) => openModel(choice.credentialId, choice.modelId, null)}
            panel={connectionAt === "main" ? panelFor(true) : null}
            thinking
            onChanged={() => void refresh()}
            headerAction={
              // Waits for the main role so its first key is what was already saved.
              mainRole && !me.needsModel ? (
                <SpaceBotsModelButton
                  mainModelKey={`${me.spaceId}:${
                    mainChoice
                      ? modelRoleChoiceKey(mainChoice)
                      : `${me.defaultProvider ?? ""}:${me.defaultModel ?? ""}`
                  }`}
                />
              ) : null
            }
          />
          {!firstConnection && approvalMode === "auto" ? (
            <ModelRoleSettings
              userId={me.userId}
              spaceId={me.spaceId}
              scope={scope}
              credentials={credentials}
              modelRole="approval"
              title={t`Approval model`}
              defaultLabel={t`Choose a model`}
              providers={providers}
              providerLabel={providerLabel}
              onConnect={(next, intent) => openConnection(next, intent, null, "approval")}
              onManage={(_id, credentialId) => openProvider(credentialId)}
              onManageModel={(choice) => openModel(choice.credentialId, choice.modelId, null)}
              panel={connectionAt === "approval" ? panelFor(true) : null}
            />
          ) : null}
          {!firstConnection && promoteComputerModel ? computerModelSection : null}
          {scope === "space" || firstConnection ? null : (
            <ProvidersSection
              credentials={credentials}
              providers={allProviders}
              name={connectionName}
              disabled={busy}
              onAdd={(next) => openConnection(next, null, null, "providers:add")}
              onOpen={(entry) => openProvider(entry.id)}
              panel={connectionAt === "providers:add" ? panelFor(true) : null}
            />
          )}
          {/* Starter credits already run a model before the first connection. */}
          {scope === "account" && (!firstConnection || me.starterCredits) ? (
            <AccountResponseTimeoutRow value={me.modelResponseTimeoutMinutes ?? null} />
          ) : null}
          {!firstConnection && hasMoreModels ? (
            <Disclosure
              open={moreModelsOpen}
              onOpenChange={handleMoreModelsOpenChange}
              className="mb-4"
              contentClassName="pt-4"
              data-testid="more-models-section"
              summary={
                <span className="flex items-baseline gap-2 text-body text-muted-foreground">
                  <span>
                    <Trans>More models</Trans>
                  </span>
                  <span className="text-body-sm text-muted-foreground/70">{moreModelSummary}</span>
                </span>
              }
            >
              {moreModelsMounted ? (
                <>
                  {!promoteComputerModel ? computerModelSection : null}
                  <MediaModelSettings
                    userId={me.userId}
                    spaceId={me.spaceId}
                    scope={scope}
                    connectionIds={connectionIds}
                    mainModelKey={mainModelKey}
                  />
                </>
              ) : null}
            </Disclosure>
          ) : null}
          <ModelsInUse
            userId={me.userId}
            spaceId={me.spaceId}
            scope={scope}
            providerLabel={providerLabel}
          />
        </>
      ) : loading ? (
        <div className="grid place-items-center py-10">
          <Spinner
            className="size-5 text-muted-foreground"
            aria-label={t`Loading model catalog…`}
          />
        </div>
      ) : catalog.length ? null : (
        <p className="text-body-sm leading-[1.5] text-muted-foreground">
          <Trans>No model catalog is available.</Trans>
        </p>
      )}
    </>
  );

  const disconnectDialog = (
    <ConfirmDialog
      open={confirmDisconnect}
      onCancel={() => setConfirmDisconnect(false)}
      title={<Trans>Disconnect {disconnectName}?</Trans>}
      description={
        <>
          <Trans>This removes the connection from every space.</Trans>
          {disconnectWarning ? <> {disconnectWarning}</> : null}
        </>
      }
      confirmDisabled={pending === "disconnect" || disconnectPreviewLoading}
      onConfirm={() => {
        setConfirmDisconnect(false);
        setConnectionAt(null);
        setPage(null);
        intentRef.current = null;
        void disconnectCredential();
      }}
      confirmLabel={<Trans>Disconnect</Trans>}
    />
  );

  const pageCredential = page
    ? credentials.find((entry) => entry.id === page.credentialId)
    : undefined;
  const modelRemoved =
    page?.kind === "model" &&
    pageCredential &&
    !loading &&
    !connectionServesModel(pageCredential, catalog, page.modelId);
  useEffect(() => {
    if (modelRemoved && page) setPage({ kind: "provider", credentialId: page.credentialId });
  }, [modelRemoved, page]);
  const body =
    page && pageCredential ? (
      <div ref={pageRef}>
        {page.kind === "provider" || modelRemoved ? (
          <ProviderPage
            title={connected ? selectedConnectionName : connectionName(pageCredential)}
            connection={connectionPanel}
            footer={connectionFooter}
            models={providerModels(pageCredential)}
            credential={pageCredential}
            accountResponseTimeoutMinutes={me?.modelResponseTimeoutMinutes ?? null}
            onBack={() => {
              model.leaveForm();
              setPage(null);
            }}
            onOpenModel={(modelId) => openModel(pageCredential.id, modelId, page)}
          />
        ) : (
          <div data-testid="model-settings-page">
            <div className="mb-6">
              <SettingsPageHeader
                title={connectedModelLabel(
                  pageCredential,
                  page.modelId,
                  catalogEntry(pageCredential.provider, page.modelId),
                )}
                subtitle={connectionName(pageCredential)}
                onBack={() =>
                  page.back?.kind === "provider"
                    ? openProvider(page.back.credentialId)
                    : setPage(page.back)
                }
              />
            </div>
            <ModelSettingsPanel
              key={`${pageCredential.id}:${page.modelId}`}
              credential={pageCredential}
              modelId={page.modelId}
              entry={catalogEntry(pageCredential.provider, page.modelId)}
              accountResponseTimeoutMinutes={me?.modelResponseTimeoutMinutes ?? null}
            />
          </div>
        )}
      </div>
    ) : (
      content
    );

  if (embedded) {
    return (
      <div data-testid="model-settings">
        {body}
        {disconnectDialog}
      </div>
    );
  }

  return (
    <OverlayDialog
      onClose={handleClose}
      size="2xl"
      title={<Trans>Models</Trans>}
      closeLabel={t`Close model settings`}
    >
      <div className="max-w-[600px]">
        {body}
        {disconnectDialog}
      </div>
    </OverlayDialog>
  );
}
