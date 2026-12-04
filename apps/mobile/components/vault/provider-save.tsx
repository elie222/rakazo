import type { ProviderSaveTo, ProviderSaveView } from "@rakazo/contracts";
import { decodeLoginSecret } from "@rakazo/contracts";
import { providerSaveWaitingText } from "@rakazo/i18n/vault";
import { lazy, Suspense, useState } from "react";
import { accountRpcQuery, targetRpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import type { VaultSave } from "../../lib/vault/vault";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";

// The sheet loads only once a save opens, so a deployment without a provider never loads it.
const ProviderSaveSheet = lazy(() => import("./provider-save-sheet"));

/**
 * What Settings → Vault adds on the phone for saving a new login into a paired provider instead of
 * the vault: the targets the New login sheet offers, sending a login, the rows of saves still
 * waiting for approval on the provider's machine, and the sheet a sent save shows. Everything stays
 * hidden where no provider saves.
 */
export function useProviderSave({
  target,
  withIdentityConfirmation,
  onChanged,
  onOpenLogin,
}: {
  target: SettingsTarget;
  withIdentityConfirmation: <T>(action: () => Promise<T>) => Promise<T>;
  /** The vault list changed: a saved login became a provider login. */
  onChanged: () => void;
  /** Opens a vault login by its name. */
  onOpenLogin: (name: string) => void;
}) {
  const scope = target.scope;
  const status = useScreenQuery(accountRpcQuery("credentialProviders/status"));
  const available = status.data?.available === true;
  const targetsRead = useScreenQuery(
    targetRpcQuery(target, "credentialProviders/saveTargets", { scope }),
    { enabled: available },
  );
  const savesRead = useScreenQuery(targetRpcQuery(target, "credentialProviders/saves", { scope }), {
    enabled: available,
  });
  const targets = targetsRead.data?.providers.length ? targetsRead.data : undefined;
  const [shown, setShown] = useState<ProviderSaveView | null>(null);
  const labelOf = (connectionId: string) =>
    status.data?.connections.find((entry) => entry.id === connectionId)?.label ?? "";
  const waiting = savesRead.data?.filter((save) => save.state === "pending") ?? [];

  // The editor waits on the send, so it keeps what was typed when it fails.
  const sending = useSave({
    target,
    save: async (
      input: {
        to: ProviderSaveTo;
        save: VaultSave;
        done: { resolve: () => void; reject: (error: unknown) => void };
      },
      send,
    ) => {
      const { to, save, done } = input;
      const login = decodeLoginSecret(save.value ?? "");
      try {
        const sent = await withIdentityConfirmation(() =>
          send("credentialProviders/requestSave", {
            scope,
            connectionId: to.connectionId,
            bot: to.bot,
            site: save.destination.origin ?? "",
            ...(save.title ? { title: save.title } : {}),
            fields: login.fields,
            ...(login.otp ? { otp: login.otp } : {}),
          }),
        );
        done.resolve();
        return sent;
      } catch (error) {
        done.reject(error);
        throw error;
      }
    },
    onSaved: (sent) => {
      setShown(sent);
      void savesRead.refetch();
    },
  });

  function send(to: ProviderSaveTo, save: VaultSave) {
    if (!save.value || !save.destination.origin) return Promise.resolve();
    return new Promise<void>((resolve, reject) =>
      sending.run({ to, save, done: { resolve, reject } }),
    );
  }

  return {
    targets,
    send,
    view: (
      <>
        {waiting.length ? (
          <SettingsGroup>
            {waiting.map((save) => {
              const label = labelOf(save.connectionId);
              return (
                <SettingsRow
                  key={save.requestId}
                  accessibilityRole="button"
                  title={save.title}
                  detail={providerSaveWaitingText(label)}
                  chevron="right"
                  onPress={() => setShown(save)}
                />
              );
            })}
          </SettingsGroup>
        ) : null}
        <Suspense fallback={null}>
          {shown ? (
            <ProviderSaveSheet
              key={shown.requestId}
              target={target}
              initial={shown}
              label={labelOf(shown.connectionId)}
              onClose={() => {
                setShown(null);
                void savesRead.refetch();
                onChanged();
              }}
              onOpenLogin={(name) => {
                setShown(null);
                void savesRead.refetch();
                onChanged();
                onOpenLogin(name);
              }}
            />
          ) : null}
        </Suspense>
      </>
    ),
  };
}
