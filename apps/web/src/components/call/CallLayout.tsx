import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useState } from "react";
import { Outlet, useNavigate } from "react-router-dom";
import { useCallVoice } from "../../lib/calls/device-voice";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSpaceQueries } from "../../lib/query/query";
import { selectedSpaceId } from "../../lib/query/rpc";
import { LazyCallCard, LazyCallReturnBar } from "./LazyCallCard";
import { LazyIncomingCall } from "./LazyIncomingCall";
import { useIncomingCalls } from "./use-incoming-calls";

/**
 * Pages outside the shell keep an ongoing call in reach and still ring for incoming ones;
 * the shell rings from its own roster.
 */
export function CallLayout() {
  const navigate = useNavigate();
  useDesktopMenu();
  const [spaceId] = useState(selectedSpaceId);
  const queries = useSpaceQueries(spaceId);
  const me = useQuery(queries.me.queryOptions()).data;
  const callsEnabled = me?.phoneCallsEnabled === true;
  const calls = useIncomingCalls(callsEnabled ? me.spaceId : undefined);
  const voiceStatus = useQuery({
    ...queries.voice.status.queryOptions(),
    enabled: callsEnabled,
  }).data;
  const voice = useCallVoice(callsEnabled ? voiceStatus : null);
  return (
    <div className="flex h-full flex-col">
      <LazyCallReturnBar />
      <div className="min-h-0 flex-1">
        <Outlet />
      </div>
      <LazyCallCard onSettings={() => navigate("/app?settings=voice")} />
      <LazyIncomingCall
        {...voice}
        bots={calls}
        transcribe={voiceStatus ? Boolean(voiceStatus.transcribe) : undefined}
        realtime={voiceStatus ? Boolean(voiceStatus.realtime) : undefined}
        realtimeOnly={voiceStatus?.realtimeOnly}
        onAnswered={(botId, answeredSpaceId) => {
          // Stay on this page if another tab switched Spaces, so opening the shell does not reload and drop the call.
          const current = selectedSpaceId();
          const target = answeredSpaceId ?? me?.spaceId ?? spaceId;
          if (current === spaceId || (current !== null && current === target)) {
            navigate(`/app/${botId}`);
          }
        }}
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
