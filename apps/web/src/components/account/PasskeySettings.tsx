import { Trans, useLingui } from "@lingui/react/macro";
import { Button, FormActions, Input, toast } from "@rakazo/ui-web";
import { Pencil, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { authClient } from "../../lib/auth/auth";
import {
  passkeyErrorText,
  passkeysChanged,
  usePasskeysSupported,
  usePasskeysVersion,
} from "../../lib/auth/passkeys";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSave } from "../../lib/query/query";
import { ConfirmDialog } from "../ConfirmDialog";
import { Notice } from "../Notice";
import { SettingsRow } from "../settings/SettingsRows";

type PasskeyRow = {
  id: string;
  name?: string | null;
  createdAt: Date | string;
};

/** The account's passkeys, shown only where this browser can use them. */
export function PasskeySettings() {
  const supported = usePasskeysSupported();
  // Reloads after this page adds or removes a passkey anywhere, the sidebar offer included.
  const version = usePasskeysVersion();
  const [attempt, setAttempt] = useState(0);
  return supported ? (
    <PasskeyList key={`${version}:${attempt}`} onRetry={() => setAttempt((value) => value + 1)} />
  ) : null;
}

function PasskeyList({ onRetry }: { onRetry: () => void }) {
  const { t } = useLingui();
  const [passkeys, setPasskeys] = useState<PasskeyRow[]>([]);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState<PasskeyRow | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let active = true;
    void authClient.passkey.listUserPasskeys().then(
      (result) => {
        if (!active) return;
        setLoadFailed(!result.data);
        if (result.data) setPasskeys(result.data);
      },
      () => {
        if (active) setLoadFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  // Passkeys belong to the sign-in, not a space, so the change never needs the API client.
  const change = useSave({
    save: async (action: () => Promise<{ error?: unknown }>) => {
      const result = await action().catch(() => {
        throw new Error(t`Could not reach the server`);
      });
      // A cancelled prompt fails without a message, so nothing is shown.
      if (result.error)
        throw new Error(passkeyErrorText(result.error, t`Could not continue`) ?? "");
      // Sent even after this list is gone: it remounts the list fresh and closes an open offer.
      passkeysChanged();
    },
    // A removal says why in its confirmation, which stays open.
    onFailed: ({ message }) => {
      if (message && !deleting) toast.error(message);
    },
  });
  const pending = change.pending;
  const error = change.error?.message || null;

  function rename() {
    if (!renaming) return;
    const name = renaming.name.trim();
    if (!name) return;
    const { id } = renaming;
    change.run(() => authClient.passkey.updatePasskey({ id, name }));
  }

  function remove() {
    if (!deleting) return;
    const { id } = deleting;
    change.run(() => authClient.passkey.deletePasskey({ id }));
  }

  return (
    <div className="divide-y divide-border" data-testid="passkey-settings">
      <SettingsRow
        label={<Trans>Passkeys</Trans>}
        control={
          <Button
            variant="secondary"
            size="sm"
            disabled={pending}
            onClick={() => change.run(() => authClient.passkey.addPasskey())}
          >
            <Trans>Add passkey</Trans>
          </Button>
        }
      >
        {loadFailed ? (
          <Notice tone="error" className="mt-2">
            <Trans>Could not load</Trans>
            <Button variant="secondary" size="xs" className="ms-2" onClick={onRetry}>
              <Trans>Retry</Trans>
            </Button>
          </Notice>
        ) : null}
      </SettingsRow>
      {passkeys.length > 0 ? (
        <ul className="divide-y divide-border">
          {passkeys.map((passkey) => (
            <li key={passkey.id} className="flex min-h-15 items-center gap-2 px-4 py-3">
              {renaming?.id === passkey.id ? (
                <form
                  className="flex flex-1 items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    rename();
                  }}
                >
                  <Input
                    aria-label={t`Rename`}
                    value={renaming.name}
                    maxLength={100}
                    autoFocus
                    onChange={(event) => setRenaming({ id: passkey.id, name: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) {
                        if (event.key === "Escape") event.stopPropagation();
                        return;
                      }
                      if (event.key === "Escape") setRenaming(null);
                    }}
                    className="flex-1"
                  />
                  <FormActions className="shrink-0">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setRenaming(null)}
                    >
                      <Trans>Cancel</Trans>
                    </Button>
                    <Button type="submit" size="sm" disabled={pending || !renaming.name.trim()}>
                      <Trans>Save</Trans>
                    </Button>
                  </FormActions>
                </form>
              ) : (
                <>
                  <p className="flex min-w-0 flex-1 items-baseline gap-2 text-body text-foreground">
                    <span className="truncate">{passkeyLabel(passkey, t`Passkey`)}</span>
                    <span className="shrink-0 text-body-sm text-muted-foreground">
                      {formatRelativeTime(new Date(passkey.createdAt).toISOString())}
                    </span>
                  </p>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t`Rename`}
                    disabled={pending}
                    onClick={() => setRenaming({ id: passkey.id, name: passkey.name ?? "" })}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t`Delete`}
                    disabled={pending}
                    className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive active:bg-destructive/20 dark:hover:bg-destructive/20 dark:active:bg-destructive/30"
                    onClick={() => setDeleting(passkey)}
                  >
                    <Trash2 />
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {deleting ? (
        <ConfirmDialog
          onCancel={() => {
            setDeleting(null);
            change.reset();
          }}
          title={t`Delete "${passkeyLabel(deleting, t`Passkey`)}"?`}
          description={<Trans>This can't be undone.</Trans>}
          error={error}
          busy={pending}
          onConfirm={remove}
          confirmLabel={pending ? <Trans>Deleting…</Trans> : <Trans>Delete</Trans>}
        />
      ) : null}
    </div>
  );
}

function passkeyLabel(passkey: PasskeyRow, fallback: string): string {
  return passkey.name?.trim() || fallback;
}
