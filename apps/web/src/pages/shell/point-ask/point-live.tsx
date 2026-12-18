import { useLingui } from "@lingui/react/macro";
import type { LiveConsent } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { Button, Input } from "@rakazo/ui-web";
import { AudioLines, Keyboard, Mic, MicOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { LiveApproval, LiveVoiceClient } from "../../../lib/calls/live-voice-client";
import { approveLiveControl } from "../../../lib/calls/voice-consent";
import { desktopBridge } from "../../../lib/platform/desktop";
import { useQueryUserId } from "../../../lib/query/query";
import { createSpaceRpc, selectedSpaceId } from "../../../lib/query/rpc";
import { approvalText } from "./approval-text";

export function PointLive({
  autoStart,
  localSpeech,
  app,
  targetApp,
  alternateApp,
  shareWindow,
  selection,
  onHighlight,
  deviceId,
  botId,
  close,
}: {
  autoStart?: boolean;
  localSpeech?: boolean;
  app: string;
  targetApp: string;
  alternateApp?: string;
  shareWindow: (enabled: boolean, consent?: LiveConsent) => Promise<string | undefined> | undefined;
  selection?: string;
  onHighlight: (label: string, window?: string) => void;
  deviceId: string;
  botId?: string;
  close: () => void;
}) {
  const { t } = useLingui();
  const userId = useQueryUserId();
  const [phase, setPhase] = useState<"idle" | "connecting" | "live" | "error">("idle");
  const [activeApp, setActiveApp] = useState(app);
  const [activity, setActivity] = useState<"listening" | "thinking" | "speaking">("listening");
  const [micReady, setMicReady] = useState(false);
  const [typing, setTyping] = useState(false);
  const [error, setError] = useState("");
  const [approval, setApproval] = useState<LiveApproval>();
  const [microphoneError, setMicrophoneError] = useState("");
  const [caption, setCaption] = useState("");
  const [muted, setMuted] = useState(false);
  const client = useRef<LiveVoiceClient | null>(null);
  const active = useRef(false);
  const [draft, setDraft] = useState("");

  function stop() {
    if (active.current) void shareWindow(false);
    active.current = false;
    client.current?.close();
    client.current = null;
  }
  useEffect(() => {
    let mounted = true;
    if (autoStart)
      queueMicrotask(() => {
        if (mounted) void start();
      });
    return () => {
      mounted = false;
      stop();
    };
  }, []);

  async function start() {
    if (active.current) return;
    active.current = true;
    setPhase("connecting");
    setActiveApp(app);
    setActivity("listening");
    setApproval(undefined);
    setMicrophoneError("");
    setCaption("");
    setMuted(false);
    setMicReady(false);
    const spaceId = selectedSpaceId();
    function fail(message?: string) {
      if (!active.current) return;
      stop();
      setError(message || t`Couldn’t start live control. Check Voice settings and try again.`);
      setPhase("error");
    }
    try {
      const rpc = createSpaceRpc(spaceId, userId ?? undefined);
      const [{ startLiveVoiceSession }, status] = await Promise.all([
        import("../../../lib/calls/live-voice-client"),
        autoStart ? rpc.aiConsent.status({ uses: ["voice"], liveVoice: true }) : undefined,
      ]);
      if (!active.current) return;
      const liveGrant = status
        ? await approveLiveControl(
            status,
            (consent) => shareWindow(true, consent),
            async (input) => {
              if (active.current) await rpc.aiConsent.allow(input);
            },
          )
        : await shareWindow(true);
      if (!active.current) return;
      if (!liveGrant) {
        active.current = false;
        if (autoStart) close();
        else setPhase("idle");
        return;
      }
      client.current = startLiveVoiceSession({
        botId,
        spaceId,
        callId: newClientId(),
        transcribe: localSpeech
          ? async (pcm) => desktopBridge()?.pointAsk?.transcribe?.(navigator.language, pcm) ?? null
          : undefined,
        screen: { app: targetApp, selection, deviceId, liveGrant, alternateApp },
        onTextAccepted: (text) => {
          setDraft((current) => (current.trim() === text ? "" : current));
        },
        onApproval: setApproval,
        onApp: (name) => {
          setActiveApp(name);
          setCaption("");
        },
        onHighlight,
        isActive: () => active.current,
        isMuted: () => false,
        onUpdate: (patch) => {
          if (patch.microphoneError) setMicrophoneError(patch.microphoneError);
          if (patch.microphoneReady) setMicReady(true);
          if (patch.phase) setActivity(patch.phase);
          if (patch.caption !== undefined) setCaption(patch.caption);
          else if (patch.heard) setCaption("");
          if (patch.connectedAt) setPhase("live");
        },
        onFallback: fail,
        onEnd: (message) => (message ? fail(message) : close()),
      });
    } catch {
      fail();
    }
  }

  if (phase === "idle" && !autoStart)
    return (
      <Button
        className="me-2 rounded-full"
        variant="secondary"
        size="sm"
        onClick={() => void start()}
      >
        <AudioLines />
        {t`Live`}
      </Button>
    );
  return (
    <div className="point-live-session min-w-0 flex-1">
      {phase === "error" ? (
        <div className="flex flex-col gap-2 p-3 text-body-sm">
          <p className="break-words px-1">{error}</p>
          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => (autoStart ? close() : setPhase("idle"))}
            >
              {autoStart ? t`Close` : t`Back`}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2 p-2">
          <div className="flex items-center gap-2 ps-2">
            <AudioLines className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-body-sm">
              {phase !== "live"
                ? app
                  ? t`Connecting to ${app}…`
                  : t`Connecting…`
                : activity === "speaking"
                  ? t`Speaking`
                  : activity === "thinking"
                    ? t`Thinking…`
                    : muted || microphoneError
                      ? t`Mic off`
                      : micReady
                        ? t`Listening`
                        : t`Starting microphone…`}
              {phase === "live" && <span className="ms-2 text-muted-foreground">{activeApp}</span>}
            </span>
            {phase === "live" && !microphoneError && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t`Type a request`}
                aria-expanded={typing}
                onClick={() => setTyping(!typing)}
              >
                <Keyboard />
              </Button>
            )}
            {!microphoneError && (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={phase !== "live"}
                aria-label={muted ? t`Unmute` : t`Mute`}
                onClick={() => {
                  client.current?.setMuted(!muted);
                  setMuted(!muted);
                }}
              >
                {muted ? <MicOff /> : <Mic />}
              </Button>
            )}
            <Button
              variant="destructive"
              size="sm"
              className="rounded-full"
              onClick={() => {
                stop();
                close();
              }}
            >{t`Stop`}</Button>
          </div>
          {microphoneError && (
            <p role="status" className="px-2 text-body-sm">
              {microphoneError}
            </p>
          )}
          {caption && !approval && (
            <p
              role="status"
              className="max-h-40 overflow-auto whitespace-pre-wrap break-words px-2 pb-1 text-body-sm"
            >
              {caption}
            </p>
          )}
          {approval && (
            <div className="flex flex-col gap-2 px-2 text-body-sm">
              <p className="max-h-24 overflow-auto whitespace-pre-wrap break-words">
                {approval.switchApp
                  ? t`Switch to ${approvalText(approval.control)}?`
                  : approval.value === undefined
                    ? t`Click ${approvalText(approval.control)}?`
                    : t`Replace the contents of ${approvalText(approval.control)} with “${approvalText(approval.value)}”?`}
              </p>
              {approval.spokenCode && micReady && !muted && !microphoneError && (
                <p className="text-muted-foreground">{t`Say “Allow ${approval.spokenCode}” or “Cancel action”`}</p>
              )}
              <div className="flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => client.current?.decide?.(approval.id, false)}
                >{t`Cancel`}</Button>
                <Button
                  size="sm"
                  onClick={() => client.current?.decide?.(approval.id, true)}
                >{t`Allow once`}</Button>
              </div>
            </div>
          )}
          {phase === "live" && (typing || microphoneError) && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const text = draft.trim();
                if (text) client.current?.sendText(text);
              }}
            >
              <Input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                maxLength={2000}
                placeholder={t`Type a request`}
                aria-label={t`Type a request`}
              />
            </form>
          )}
        </div>
      )}
    </div>
  );
}
