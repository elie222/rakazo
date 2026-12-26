import { useLingui } from "@lingui/react/macro";
import type { SpaceSetting } from "@rakazo/contracts";
import { writeSaved } from "@rakazo/core/query";
import { Button } from "@rakazo/ui-web";
import type { QueryKey } from "@tanstack/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ComputerSizeRow, useCloudComputers } from "../../components/computers/CloudComputerSizes";
import { Notice } from "../../components/Notice";
import { ApprovalRulesSettings } from "../../components/settings/ApprovalRulesSettings";
import { SettingsGroup, SettingsRow } from "../../components/settings/SettingsRows";
import { VaultSettings } from "../../components/vault/VaultSettings";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { ModelSettingsOverlay } from "../model-settings/ModelSettingsOverlay";
import { MemoryProviderSettings } from "./MemorySettingsOverlay";
import { ResendMissedTurns } from "./ResendMissedTurns";
import { VoiceSettingsOverlay } from "./VoiceSettingsOverlay";

/**
 * Account settings the bound Space follows until the member customizes them here. A customized
 * setting shows the same panel as the account's section, editing the Space's own copy.
 */
export function SpaceSettingOverrides({
  onClose,
  onBusyChange,
  hideUntilCustomized = false,
  onUpgrade,
  ownsSpace = false,
}: {
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
  /** Hide customization controls while the Space follows every account setting. */
  hideUntilCustomized?: boolean;
  /** Opens billing, offered when a size above the plan is picked. */
  onUpgrade?: () => void;
  /** The memory provider is the whole Space's, so only its owner customizes it. */
  ownsSpace?: boolean;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const overrides = useQuery(queries.spaceSettings.overrides.queryOptions());
  const computerSize = useCloudComputers("space");
  const memory = useQuery({
    ...queries.memory.providerConfig.queryOptions({ input: { scope: "space" } }),
    enabled: ownsSpace,
  });
  const [confirmingReset, setConfirmingReset] = useState<SpaceSetting | null>(null);
  const affectedReads: Record<SpaceSetting, QueryKey[]> = {
    models: [queries.models.key(), queries.me.key()],
    voice: [queries.voice.key()],
    confirmations: [queries.approvalRules.key(), queries.autoReview.key()],
    credentials: [queries.vault.key()],
  };
  const override = useSave({
    save: async ({ setting, enabled }: { setting: SpaceSetting; enabled: boolean }, rpc) => {
      const next = await rpc.spaceSettings.setOverride({ setting, enabled });
      await writeSaved(queryClient, queries.spaceSettings.overrides.queryKey(), () => next);
    },
    // Reads that omit a scope get whichever copy applies, so they change with the override.
    stale: ({ setting }) => affectedReads[setting],
    onSaved: () => setConfirmingReset(null),
    failed: t`Something went wrong. Try again.`,
    onFailed: () => setConfirmingReset(null),
  });
  // Settings stay open while the Voice or Memory panel is saving, so its outcome is shown.
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);
  useEffect(() => {
    onBusyChange?.(voiceBusy || memoryBusy);
  }, [voiceBusy, memoryBusy, onBusyChange]);
  // A credential still saving would land in the vault a reset is deleting.
  const [vaultBusy, setVaultBusy] = useState(false);

  const settings: {
    id: SpaceSetting;
    label: string;
    panel: () => ReactNode;
    resetConfirmation?: string;
    busy?: boolean;
  }[] = [
    {
      id: "models",
      label: t`Models`,
      panel: () => <ModelSettingsOverlay embedded scope="space" onClose={onClose} />,
    },
    {
      id: "voice",
      label: t`Voice`,
      panel: () => (
        <VoiceSettingsOverlay
          embedded
          scope="space"
          onClose={onClose}
          onBusyChange={setVoiceBusy}
        />
      ),
    },
    {
      id: "confirmations",
      label: t`Approvals`,
      panel: () => <ApprovalRulesSettings scope="space" />,
    },
    {
      id: "credentials",
      label: t`Vault`,
      panel: () => <VaultSettings scope="space" onBusyChange={setVaultBusy} />,
      busy: vaultBusy,
      // Going back to the defaults deletes the Space's own credentials.
      resetConfirmation: t`Delete this Space's credentials?`,
    },
  ];

  if (overrides.data === undefined) {
    return overrides.isError ? (
      <Notice tone="error">
        {errorText(overrides.error)}
        <Button variant="ghost" size="sm" onClick={() => void overrides.refetch()}>
          {t`Retry`}
        </Button>
      </Notice>
    ) : null;
  }
  const customized = overrides.data;
  const memoryCustomized = ownsSpace && Boolean(memory.data);
  // A failed memory lookup may hide the Space's own provider, so it shows with Retry.
  const memoryUnknown = ownsSpace && memory.isError;
  if (
    hideUntilCustomized &&
    customized.length === 0 &&
    !memoryCustomized &&
    !memoryUnknown &&
    !computerSize.data?.savedSize
  ) {
    return ownsSpace && memory.data === null ? (
      <InheritedMemoryResend onBusyChange={setMemoryBusy} />
    ) : null;
  }
  const confirmTitle = settings.find(({ id }) => id === confirmingReset)?.resetConfirmation;

  return (
    <div className="space-y-3">
      <SettingsGroup title={t`Settings for this Space`} data-testid="space-setting-overrides">
        {settings.map(({ id, label, panel, resetConfirmation, busy }) => {
          const custom = customized.includes(id);
          return (
            <div key={id} data-testid={`space-setting-${id}`}>
              <SettingsRow
                label={
                  <>
                    <p>{label}</p>
                    {custom ? null : (
                      <p className="text-body-sm text-muted-foreground">{t`Same as your account`}</p>
                    )}
                  </>
                }
                control={
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-label={
                      custom ? t`Use account settings for ${label}` : t`Customize ${label}`
                    }
                    disabled={override.pending || busy}
                    onClick={() =>
                      custom && resetConfirmation
                        ? setConfirmingReset(id)
                        : override.run({ setting: id, enabled: !custom })
                    }
                  >
                    {custom ? t`Use account settings` : t`Customize`}
                  </Button>
                }
              >
                {custom ? <div className="pt-3">{panel()}</div> : null}
              </SettingsRow>
            </div>
          );
        })}
        {ownsSpace && memory.data !== undefined ? (
          <MemoryProviderOverride customized={memory.data !== null} onBusyChange={setMemoryBusy} />
        ) : ownsSpace && memory.isError ? (
          <div className="px-4 py-3">
            <Notice tone="error">
              {errorText(memory.error)}
              <Button variant="ghost" size="sm" onClick={() => void memory.refetch()}>
                {t`Retry`}
              </Button>
            </Notice>
          </div>
        ) : null}
        {computerSize.data ? (
          <ComputerSizeRow scope="space" setting={computerSize.data} onUpgrade={onUpgrade} />
        ) : computerSize.isError ? (
          <SettingsRow
            label={<p>{t`Computer size`}</p>}
            control={
              <Button
                variant="secondary"
                size="sm"
                disabled={computerSize.isFetching}
                onClick={() => void computerSize.refetch()}
              >
                {t`Retry`}
              </Button>
            }
          >
            <Notice tone="error" className="mt-2">
              {errorText(computerSize.error)}
            </Notice>
          </SettingsRow>
        ) : null}
      </SettingsGroup>
      {confirmingReset && confirmTitle ? (
        <ConfirmDialog
          onCancel={() => setConfirmingReset(null)}
          title={confirmTitle}
          description={t`This can't be undone.`}
          busy={override.pending}
          onConfirm={() => override.run({ setting: confirmingReset, enabled: false })}
          confirmLabel={t`Delete`}
        />
      ) : null}
    </div>
  );
}

/**
 * The Space's own memory provider, which replaces its owner's account one for every member.
 * Customizing opens the connect form; the Space has its own provider once that connects.
 */
function MemoryProviderOverride({
  customized,
  onBusyChange,
}: {
  customized: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [customizing, setCustomizing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const reset = useSave({
    save: (_, rpc) => rpc.memory.disconnectProvider({ scope: "space" }),
    stale: [
      queries.memory.providerConfig.key(),
      queries.memory.list.key(),
      queries.memory.budget.key(),
    ],
    onSaved: () => {
      setConfirming(false);
      setCustomizing(false);
    },
    failed: t`Something went wrong. Try again.`,
    onFailed: () => setConfirming(false),
  });
  // A disconnect still going holds settings open too, so its outcome is shown.
  useEffect(() => onBusyChange(busy || reset.pending), [busy, reset.pending, onBusyChange]);
  const custom = customized || customizing;
  const label = t`Memory provider`;
  return (
    <div data-testid="space-setting-memory">
      <SettingsRow
        label={
          <>
            <p>{label}</p>
            {custom ? null : (
              <p className="text-body-sm text-muted-foreground">{t`Same as your account`}</p>
            )}
          </>
        }
        control={
          <Button
            variant="secondary"
            size="sm"
            aria-label={custom ? t`Use account settings for ${label}` : t`Customize ${label}`}
            disabled={reset.pending || busy}
            onClick={() =>
              customized ? setConfirming(true) : setCustomizing((current) => !current)
            }
          >
            {custom ? t`Use account settings` : t`Customize`}
          </Button>
        }
      >
        {custom ? (
          <div className="pt-3">
            <MemoryProviderSettings scope="space" onBusyChange={setBusy} />
          </div>
        ) : (
          <InheritedMemoryResend onBusyChange={setBusy} />
        )}
      </SettingsRow>
      {confirming ? (
        <ConfirmDialog
          onCancel={() => setConfirming(false)}
          title={t`Disconnect this Space's memory provider?`}
          description={t`This can't be undone.`}
          busy={reset.pending}
          onConfirm={() => reset.run()}
          confirmLabel={t`Disconnect`}
        />
      ) : null}
    </div>
  );
}

// Account settings have no Space header. Read the inherited offer in this Space instead.
function InheritedMemoryResend({ onBusyChange }: { onBusyChange: (busy: boolean) => void }) {
  const queries = useSpaceQueries();
  const { data } = useQuery(
    queries.memory.providerConfig.queryOptions({ input: { scope: "account" } }),
  );
  return data?.missedTurns ? (
    <ResendMissedTurns
      scope="account"
      offer={data.missedTurns}
      connectionLabel={data.connectionLabel}
      onBusyChange={onBusyChange}
    />
  ) : null;
}
