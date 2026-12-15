import { useLingui } from "@lingui/react/macro";
import type { ScreenApproval } from "@rakazo/contracts/voice-live";
import { newClientId } from "@rakazo/core";
import { Button, Input } from "@rakazo/ui-web";
import { AudioLines, Mic, MicOff } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import type { LiveVoiceClient } from "../../../lib/calls/live-voice-client";
import { selectedSpaceId } from "../../../lib/query/rpc";

export function PointLive({
  app,
  targetApp,
  alternateApp,
  shareWindow,
  selection,
  onHighlight,
  deviceId,
  botId,
  close,
  children,
}: {
  app: string;
  targetApp: string;
  alternateApp?: string;
  shareWindow: (enabled: boolean) => Promise<string | undefined> | undefined;
  selection: string;
  onHighlight: (label: string, window?: string) => void;
  deviceId: string;
  botId: string;
  close: () => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const [phase, setPhase] = useState<"idle" | "confirm" | "connecting" | "live" | "error">("idle");
  const [error, setError] = useState("");
  const [approval, setApproval] = useState<ScreenApproval>();
  const [noMic, setNoMic] = useState(false);
  const [caption, setCaption] = useState("");
  const [muted, setMuted] = useState(false);
  const client = useRef<LiveVoiceClient | null>(null);
  const active = useRef(false);

  function stop() {
    if (active.current) void shareWindow(false);
    active.current = false;
    client.current?.close();
    client.current = null;
  }
  useEffect(() => stop, []);

  async function start() {
    if (active.current) return;
    active.current = true;
    setPhase("connecting");
    setApproval(undefined);
    setNoMic(false);
    setCaption("");
    setMuted(false);
    const spaceId = selectedSpaceId();
    function fail(message?: string) {
      if (!active.current) return;
      stop();
      setError(message || t`Couldn’t start live control. Check Voice settings and try again.`);
      setPhase("error");
    }
    try {
      const { startLiveVoiceSession } = await import("../../../lib/calls/live-voice-client");
      if (!active.current) return;
      const liveGrant = await shareWindow(true);
      if (!liveGrant) return fail();
      if (!active.current) return;
      client.current = startLiveVoiceSession({
        botId,
        spaceId,
        callId: newClientId(),
        screen: { app: targetApp, selection, deviceId, liveGrant, alternateApp },
        onApproval: setApproval,
        onHighlight,
        isActive: () => active.current,
        isMuted: () => false,
        onUpdate: (patch) => {
          if (patch.microphoneError) setNoMic(true);
          if (patch.caption) setCaption(patch.caption);
          if (patch.connectedAt) setPhase("live");
        },
        onFallback: fail,
        onEnd: (message) => (message ? fail(message) : close()),
      });
    } catch {
      fail();
    }
  }

  return (
    <>
      <div className={phase === "idle" ? "flex items-center" : "hidden"}>
        <div className="min-w-0 flex-1">{children}</div>
        <Button
          className="me-2 rounded-full"
          variant="secondary"
          size="sm"
          onClick={() => setPhase("confirm")}
        >
          <AudioLines />
          {t`Live`}
        </Button>
      </div>
      {phase === "idle" ? null : phase === "confirm" || phase === "error" ? (
        <div className="flex flex-col gap-2 p-3 text-body-sm">
          <p className="break-words px-1">
            {phase === "error"
              ? error
              : t`Let your voice provider read and control ${app} while you talk? It will receive your audio and window text, and may see images of the whole app window.`}
          </p>
          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setPhase("idle")}
            >{t`Back`}</Button>
            {phase === "confirm" && (
              <Button size="sm" onClick={() => void start()}>{t`Start live control`}</Button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2 p-2">
          <div className="flex items-center gap-2 ps-2">
            <AudioLines className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-body-sm">
              {phase === "connecting" ? t`Connecting to ${app}…` : t`Controlling ${app}`}
            </span>
            {!noMic && (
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
          {noMic && caption && (
            <p className="max-h-24 overflow-auto break-words px-2 text-body-sm">{caption}</p>
          )}
          {approval && (
            <div className="flex flex-col gap-2 px-2 text-body-sm">
              <p className="max-h-24 overflow-auto whitespace-pre-wrap break-words">
                {approval.value === undefined
                  ? t`Click ${approval.control}?`
                  : t`Replace the contents of ${approval.control} with “${approval.value}”?`}
              </p>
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
          {phase === "live" && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const form = event.currentTarget;
                const text = String(new FormData(form).get("request") ?? "").trim();
                if (text) client.current?.sendText(text);
                form.reset();
              }}
            >
              <Input
                name="request"
                maxLength={2000}
                placeholder={t`Type a request`}
                aria-label={t`Type a request`}
              />
            </form>
          )}
        </div>
      )}
    </>
  );
}
