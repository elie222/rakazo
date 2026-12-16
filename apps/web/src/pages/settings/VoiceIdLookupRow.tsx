import { Trans, useLingui } from "@lingui/react/macro";
import type { SettingsScope, VoiceInfo } from "@rakazo/contracts";
import { Button, Input } from "@rakazo/ui-web";
import { useId, useRef, useState } from "react";
import { SettingsRow } from "../../components/settings/SettingsRows";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { isComposingKey } from "../shell/shell-shortcuts";

export function VoiceIdLookupRow({
  provider,
  scope,
  disabled,
  onConfirm,
  onError,
}: {
  provider: string;
  scope: SettingsScope;
  disabled: boolean;
  onConfirm: (voice: VoiceInfo) => Promise<boolean>;
  onError: (message: string | null) => void;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const inputId = useId();
  const [voiceIdInput, setVoiceIdInput] = useState("");
  const [checking, setChecking] = useState(false);
  const [found, setFound] = useState<VoiceInfo | null>(null);
  const requestRef = useRef(0);
  const busy = disabled || checking;

  async function lookupVoice() {
    const id = voiceIdInput.trim();
    if (!id || busy) return;
    const request = ++requestRef.current;
    onError(null);
    setFound(null);
    setChecking(true);
    try {
      const voice = await rpc.voice.lookupVoice({ scope, provider, voiceId: id });
      if (request === requestRef.current) setFound(voice);
    } catch (err) {
      if (request === requestRef.current) {
        onError(errorText(err, t`Could not find a voice with that ID`));
      }
    } finally {
      if (request === requestRef.current) setChecking(false);
    }
  }

  async function confirmVoice() {
    if (!found || busy) return;
    if (await onConfirm(found)) {
      setFound(null);
      setVoiceIdInput("");
    }
  }

  return (
    <SettingsRow
      label={t`Voice ID`}
      labelFor={inputId}
      control={
        <>
          <Input
            id={inputId}
            className="w-56 max-w-full"
            autoComplete="off"
            spellCheck={false}
            value={voiceIdInput}
            disabled={busy}
            placeholder={t`Paste a voice ID`}
            onChange={(event) => {
              setVoiceIdInput(event.target.value);
              setFound(null);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isComposingKey(event.nativeEvent)) return;
              event.preventDefault();
              void lookupVoice();
            }}
          />
          <Button
            type="button"
            variant="secondary"
            disabled={busy || !voiceIdInput.trim()}
            onClick={() => void lookupVoice()}
          >
            {checking ? <Trans>Checking…</Trans> : <Trans>Check</Trans>}
          </Button>
        </>
      }
    >
      {found ? (
        <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
          <div className="min-w-0">
            <div className="truncate text-body-sm font-medium text-foreground">{found.label}</div>
            {found.description ? (
              <div className="truncate text-caption text-muted-foreground">{found.description}</div>
            ) : null}
          </div>
          <Button type="button" disabled={busy} onClick={() => void confirmVoice()}>
            <Trans>Use voice</Trans>
          </Button>
        </div>
      ) : null}
    </SettingsRow>
  );
}
