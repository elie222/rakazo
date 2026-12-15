import { useLingui } from "@lingui/react/macro";
import type { ScreenApproval } from "@rakazo/contracts/voice-live";
import { newClientId } from "@rakazo/core";
import { Button, Input } from "@rakazo/ui-web";
import { AudioLines, Mic, MicOff } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import type { LiveVoiceClient } from "../../../lib/calls/live-voice-client";
import { selectedSpaceId } from "../../../lib/query/rpc";
import { approvalText } from "./approval-text";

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
  const [phase, setPhase] = useState<"idle" | "connecting" | "live" | "error">("idle");
  const [error, setError] = useState("");
  const [approval, setApproval] = useState<ScreenApproval>();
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
  useEffect(() => stop, []);

  async function start() {
    if (active.current) return;
    active.current = true;
    setPhase("connecting");
    setApproval(undefined);
    setMicrophoneError("");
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
      if (!active.current) return;
      if (!liveGrant) {
        active.current = false;
        setPhase("idle");
        return;
      }
      client.current = startLiveVoiceSession({
        botId,
        spaceId,
        callId: newClientId(),
        screen: { app: targetApp, selection, deviceId, liveGrant, alternateApp },
        onTextAccepted: (text) => {
          setDraft((current) => (current.trim() === text ? "" : current));
        },
        onApproval: setApproval,
        onHighlight,
        isActive: () => active.current,
        isMuted: () => false,
        onUpdate: (patch) => {
          if (patch.microphoneError) setMicrophoneError(patch.microphoneError);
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
          onClick={() => void start()}
        >
          <AudioLines />
          {t`Live`}
        </Button>
      </div>
      {phase === "idle" ? null : phase === "error" ? (
        <div className="flex flex-col gap-2 p-3 text-body-sm">
          <p className="break-words px-1">{error}</p>
          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setPhase("idle")}
            >{t`Back`}</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2 p-2">
          <div className="flex items-center gap-2 ps-2">
            <AudioLines className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-body-sm">
              {phase === "connecting" ? t`Connecting to ${app}…` : t`Controlling ${app}`}
            </span>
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
          {microphoneError && caption && (
            <p className="max-h-24 overflow-auto break-words px-2 text-body-sm">{caption}</p>
          )}
          {approval && (
            <div className="flex flex-col gap-2 px-2 text-body-sm">
              <p className="max-h-24 overflow-auto whitespace-pre-wrap break-words">
                {approval.value === undefined
                  ? t`Click ${approvalText(approval.control)}?`
                  : t`Replace the contents of ${approvalText(approval.control)} with “${approvalText(approval.value)}”?`}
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
    </>
  );
}
