import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { Bot } from "@rakazo/contracts";
import { nextIncomingCall, respondToIncomingCall } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { BotAvatar, Button, defaultBotAvatarValue } from "@rakazo/ui-web";
import { Phone, PhoneOff } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { beginCallAnswer } from "../../lib/calls/call-activity";
import { callAutoLanguage } from "../../lib/calls/call-language-preference";
import {
  getSnapshot,
  isLeavingSession,
  prepareCallAudio,
  startCall,
  useCallEndedNotice,
  useCallSession,
} from "../../lib/calls/call-session";
import { rpc, selectedSpaceId } from "../../lib/query/rpc";
import { useBoundSpaceId } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { useEventListener } from "../../lib/use-event-listener";
import { CallWindow } from "./CallWindow";

/** Two short rising tones every two seconds: an incoming ring, unlike the outgoing ringback. */
function startRingtone(): () => void {
  const Context =
    globalThis.AudioContext ??
    (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Context) return () => undefined;
  let context: AudioContext;
  try {
    context = new Context();
  } catch {
    return () => undefined;
  }
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  gain.gain.value = 0;
  oscillator.connect(gain);
  gain.connect(context.destination);
  const ring = () => {
    const at = context.currentTime + 0.05;
    for (const offset of [0, 0.5]) {
      oscillator.frequency.setValueAtTime(659, at + offset);
      gain.gain.setValueAtTime(0.08, at + offset);
      oscillator.frequency.setValueAtTime(784, at + offset + 0.18);
      gain.gain.setValueAtTime(0, at + offset + 0.36);
    }
  };
  ring();
  const timer = setInterval(ring, 2000);
  oscillator.start();
  return () => {
    clearInterval(timer);
    try {
      oscillator.stop();
    } catch {
      // Already stopped.
    }
    void context.close().catch(() => undefined);
  };
}

/**
 * The bot is calling: rings until the user answers, declines, or
 * the call rings out. Answering hands over to the regular call window.
 */
export function IncomingCall({
  bots,
  ready,
  deviceVoice,
  transcribe,
  realtime,
  realtimeOnly,
  liveFallbacks,
  onAnswered,
}: {
  bots: readonly (Pick<Bot, "id" | "name" | "color" | "avatarSet" | "incomingCall"> & {
    spaceId?: string;
    threadId?: string;
  })[];
  ready: boolean;
  deviceVoice?: SpeechSynthesisVoice;
  transcribe?: boolean;
  realtime?: boolean;
  realtimeOnly?: boolean;
  liveFallbacks?: boolean;
  onAnswered: (botId: string, spaceId: string | null) => void;
}) {
  const { t } = useLingui();
  const liveCall = useCallSession();
  const endedCall = useCallEndedNotice();
  const onCall = liveCall !== null || endedCall !== null;
  // The bound Space; when pinned to the server default (null), prefer the caller's resolved id
  // over falling back to shared selection.
  const boundSpaceId = useBoundSpaceId();
  const currentBoundSpaceId = useRef(boundSpaceId);
  useLayoutEffect(() => {
    currentBoundSpaceId.current = boundSpaceId;
  }, [boundSpaceId]);
  const spaceOf = (caller: { spaceId?: string }) => {
    const bound = currentBoundSpaceId.current;
    return bound ?? caller.spaceId ?? (bound === undefined ? selectedSpaceId() : null);
  };
  /** Calls this tab already acted on, so a stale roster read cannot ring them again. */
  const [handled, setHandled] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const notified = useRef(new Set<string>());
  /** Leaving the shell, switching space or a lazy route hiding the shell all clear this, so a late
   * answer must not start the call. A layout effect, because Suspense hides without passive cleanup. */
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const currentNow = Math.max(now, Date.now());
  const bot = onCall ? undefined : nextIncomingCall(bots, handled, currentNow);
  const call = bot?.incomingCall;
  const callId = call?.callId;

  const expiresAt = call?.expiresAt;
  useEffect(() => {
    if (callId) setNow(Date.now());
  }, [callId, expiresAt]);
  const untilExpiry = useMemo(
    () => (callId && expiresAt ? Math.max(0, Date.parse(expiresAt) - Date.now()) : null),
    [callId, expiresAt],
  );
  useTimeout(() => setNow(Date.now()), untilExpiry, `${callId}:${expiresAt}`);

  useEffect(() => {
    if (!callId) return;
    setError(null);
    return startRingtone();
  }, [callId]);

  const notification = useRef<Notification | null>(null);
  useEffect(() => {
    return () => {
      notification.current?.close();
      notification.current = null;
    };
  }, [callId]);

  const notify = () => {
    if (!bot || !call || notified.current.has(call.callId)) return;
    if (document.visibilityState === "visible" || typeof Notification === "undefined") return;
    if (Notification.permission !== "granted") return;
    const notice = new Notification(t`${bot.name} is calling you`, {
      tag: `call:${call.callId}`,
      requireInteraction: true,
    });
    notification.current = notice;
    notified.current.add(call.callId);
    notice.onclick = () => {
      window.focus();
      notice.close();
    };
  };
  useEffect(notify, [bot, call, t]);
  useEventListener(document, "visibilitychange", notify);

  if (!bot || !call) return null;

  const settle = async () => {
    // The page reloads for another session: its cookie may belong to someone else now.
    if (isLeavingSession()) return;
    setBusy(true);
    setError(null);
    try {
      await respondToIncomingCall(call, () =>
        rpc.notifications.declineIncomingCall(
          { callId: call.callId },
          { context: { spaceId: spaceOf(bot) } },
        ),
      );
      setHandled((current) => new Set(current).add(call.callId));
    } catch (cause) {
      // Already answered elsewhere or rung out: there is nothing left to decline.
      if ((cause as { code?: string } | null)?.code === "CONFLICT")
        setHandled((current) => new Set(current).add(call.callId));
      else setError(errorText(cause, t`Could not send that`));
    } finally {
      setBusy(false);
    }
  };

  const answer = async () => {
    if (!ready || isLeavingSession()) return;
    prepareCallAudio();
    setBusy(true);
    setError(null);
    const target = { botId: bot.id, callId: call.callId };
    const context = { spaceId: spaceOf(bot) };
    const finishAnswer = beginCallAnswer();
    try {
      const answered = await respondToIncomingCall(call, () =>
        rpc.threads.answerCall({ ...target, answerKey: crypto.randomUUID() }, { context }),
      );
      // The page reloads for another session: a hang-up now would carry that session's cookie.
      if (isLeavingSession()) return;
      if (mounted.current) setHandled((current) => new Set(current).add(call.callId));
      if (getSnapshot() || !mounted.current || spaceOf(bot) !== context.spaceId) {
        // Another call or view took over. Close the accepted call without replacing it.
        void bestEffort("close superseded incoming call", rpc.threads.endCall(target, { context }));
        return;
      }
      const { answerKey } = answered;
      const settle = (started: boolean) => {
        if (!answerKey) return;
        const settled = started ? rpc.threads.confirmCallAnswer : rpc.threads.releaseCallAnswer;
        void bestEffort("settle an answered call", settled({ ...target, answerKey }, { context }));
      };
      startCall({
        botId: bot.id,
        botName: bot.name,
        botColor: bot.color,
        botAvatarSet: bot.avatarSet,
        deviceVoice,
        transcribe,
        realtime,
        realtimeOnly,
        liveFallbacks,
        autoLanguage: callAutoLanguage.get(),
        answered: { callId: call.callId, opening: answered.opening, settle },
        threadId: bot.threadId,
        spaceId: context.spaceId,
      });
      onAnswered(bot.id, context.spaceId);
    } catch (cause) {
      if ((cause as { code?: string } | null)?.code === "CONFLICT") {
        setHandled((current) => new Set(current).add(call.callId));
      }
      setError(errorText(cause, t`This call is no longer ringing.`));
    } finally {
      finishAnswer();
      setBusy(false);
    }
  };

  return (
    <CallWindow
      data-testid="incoming-call"
      role="alertdialog"
      aria-label={t`${bot.name} is calling you`}
      className="fixed inset-0 z-50 flex flex-col items-center bg-background px-7 pt-[max(env(safe-area-inset-top),56px)] pb-[max(env(safe-area-inset-bottom),40px)] md:inset-auto md:end-4 md:top-16 md:w-[360px] md:items-stretch md:gap-4 md:rounded-[22px] md:border md:border-border md:bg-card md:p-[18px] md:shadow-lg"
    >
      <div className="flex flex-1 flex-col items-center justify-center gap-5 md:flex-none md:flex-row md:justify-start md:gap-3.5">
        <span className="relative grid size-32 shrink-0 place-items-center md:size-14">
          <span
            aria-hidden="true"
            className="absolute inset-0 animate-ping rounded-full border-2"
            style={{ borderColor: defaultBotAvatarValue(bot.color) }}
          />
          <span className="md:hidden">
            <BotAvatar avatarSet={bot.avatarSet} color={bot.color} identity={bot.id} size={120} />
          </span>
          <span className="hidden md:block">
            <BotAvatar avatarSet={bot.avatarSet} color={bot.color} identity={bot.id} size={52} />
          </span>
        </span>
        <span className="flex flex-col items-center gap-1 md:items-start">
          <span className="text-heading1 font-semibold text-foreground md:text-heading3" dir="auto">
            {bot.name}
          </span>
        </span>
      </div>
      <p
        className="my-4 max-w-80 rounded-xl bg-muted px-3 py-2 text-body text-foreground md:my-0 md:max-w-none"
        dir="auto"
      >
        {call.reason}
      </p>
      {!ready ? (
        <p
          role="status"
          className="text-body text-muted-foreground"
        >{t`Voice chat isn’t ready on this device.`}</p>
      ) : null}
      {error ? (
        <p role="alert" className="mb-4 text-center text-body text-destructive md:mb-0">
          {error}
        </p>
      ) : null}
      <div className="grid w-full max-w-80 grid-cols-2 gap-3 md:max-w-none">
        <Button
          variant="destructive"
          className="h-14 text-body md:h-11"
          disabled={busy}
          onClick={() => void settle()}
        >
          <PhoneOff className="size-5" aria-hidden="true" />
          {t`Decline`}
        </Button>
        <Button
          disabled={busy || !ready}
          className="h-14 bg-success text-body text-background hover:bg-success/90 md:h-11"
          onClick={() => void answer()}
        >
          <Phone className="size-5" aria-hidden="true" />
          {t({ message: "Answer", context: "incoming call" })}
        </Button>
      </div>
    </CallWindow>
  );
}
