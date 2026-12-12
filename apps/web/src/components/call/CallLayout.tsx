import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import { Outlet, useNavigate } from "react-router-dom";
import { useDeviceCallVoice } from "../../lib/calls/device-voice";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSpaceQueries } from "../../lib/query/query";
import { CallCard, CallReturnBar } from "./CallCard";
import { IncomingCall } from "./IncomingCall";
import { useIncomingCalls } from "./use-incoming-calls";

/**
 * Pages outside the shell keep an ongoing call in reach and still ring for incoming ones;
 * the shell rings from its own roster.
 */
export function CallLayout() {
  const navigate = useNavigate();
  useDesktopMenu();
  const queries = useSpaceQueries();
  const me = useQuery(queries.me.queryOptions()).data;
  const callsEnabled = me?.phoneCallsEnabled === true;
  const calls = useIncomingCalls(callsEnabled ? me.spaceId : undefined);
  const voiceStatus = useQuery({
    ...queries.voice.status.queryOptions(),
    enabled: callsEnabled,
  }).data;
  const deviceVoice = useDeviceCallVoice(callsEnabled ? voiceStatus : null);
  return (
    <div className="flex h-full flex-col">
      <CallReturnBar />
      <div className="min-h-0 flex-1">
        <Outlet />
      </div>
      <CallCard onSettings={() => navigate("/app?settings=voice")} />
      <IncomingCall
        deviceVoice={deviceVoice}
        bots={calls}
        transcribe={voiceStatus ? Boolean(voiceStatus.transcribe) : undefined}
        onAnswered={(botId) => navigate(`/app/${botId}`)}
      />
    </div>
  );
}

/**
 * The desktop app's Back, Forward and Settings… menu items, which the shell answers on its own
 * pages. Its other commands act on the chat, so they stay with the shell.
 */
function useDesktopMenu() {
  const navigate = useNavigate();
  const step = useEffectEvent((delta: number) => void navigate(delta));
  const openSettings = useEffectEvent(() => void navigate("/app?settings=general"));
  useEffect(() => {
    const bridge = desktopBridge();
    const offCommand = bridge?.menu?.onCommand((command) => {
      if (command === "back") step(-1);
      if (command === "forward") step(1);
    });
    const offSettings = bridge?.settings?.onOpen(() => openSettings());
    return () => {
      offCommand?.();
      offSettings?.();
    };
  }, []);
}
