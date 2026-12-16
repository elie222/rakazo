import { Trans, useLingui } from "@lingui/react/macro";
import type { SettingsScope, VoiceInfo } from "@rakazo/contracts";
import { Button, Disclosure, Input } from "@rakazo/ui-web";
import { useRef, useState } from "react";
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
  const [open, setOpen] = useState(false);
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
      setOpen(false);
    }
  }

  return (
    <Disclosure
      className="mt-3 text-body-sm leading-[1.5] text-muted-foreground"
      open={open}
      onOpenChange={setOpen}
      summary={<Trans>Or use a voice ID</Trans>}
    >
      {open ? (
        <div className="mt-3 space-y-3">
          <div className="flex items-center gap-2">
            <Input
              aria-label={t`Voice ID`}
              className="flex-1"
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
          </div>
          {found ? (
            <div className="flex items-center justify-between gap-3 pt-1">
              <div className="min-w-0">
                <div className="truncate text-body-sm font-medium text-foreground">
                  {found.label}
                </div>
                {found.description ? (
                  <div className="truncate text-caption text-muted-foreground">
                    {found.description}
                  </div>
                ) : null}
              </div>
              <Button type="button" disabled={busy} onClick={() => void confirmVoice()}>
                <Trans>Use voice</Trans>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </Disclosure>
  );
}
