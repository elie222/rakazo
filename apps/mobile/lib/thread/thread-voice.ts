import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { VoiceStatus } from "@rakazo/contracts";
import {
  memberName,
  nextAutoSpeakAction,
  resolvePersonaColorDef,
  speechFromBlocks,
} from "@rakazo/core";
import { cloudDefaultLabel } from "@rakazo/i18n/voice";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useFocusEffect, useNavigation, useRouter } from "expo-router";
import type { RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { Alert, AppState } from "react-native";
import type { ApiRequestContext } from "../api/api";
import { captureApiRequestContext, rpc, selectedSpaceId } from "../api/api";
import type { MobileBot, MobileMessage, MobileSnapshot } from "../api/mobile-types";
import { currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";
import { findSwitchTarget, ringOnArrival, takeRingOnArrival } from "../calls/bot-switch";
import {
  autoLanguageNeedsTranscription,
  setupWithCallAutoLanguage,
} from "../calls/call-language-preference";
import {
  getSnapshot as getCallSnapshot,
  setCallProviderTranscribe,
  startCall,
} from "../calls/call-session";
import { loadCallGreetingEnabled } from "../calls/call-sounds";
import {
  loadCallCallerName,
  probeProviderTranscribe,
  resolveVoiceCallPlan,
} from "../calls/voice-call-entry";
import { onShortcutVoiceChat, takeShortcutVoiceChat } from "../calls/voice-chat-intent";
import {
  loadDeviceVoiceEnabled,
  needsDeviceVoiceConfirmation,
  saveDeviceVoiceEnabled,
} from "../voice/device-voice";
import { available as dictationAvailable } from "../voice/dictation";
import { isTinyAsrNativeAvailable } from "../voice/tinyasr-models";
import { loadTinyAsrEnabled } from "../voice/tinyasr-preference";
import { speakQueue, speakText } from "../voice/voice";
import { speakerColorFor } from "./thread-message-text";

function speakableMessageText(message: MobileMessage): string {
  return speechFromBlocks(message.blocks);
}

/**
 * Reads a bot's finished reply aloud when the bot has auto-speak on and its chat is in front.
 * Returns a ref to the latest check, for focus effects that must not re-run on every message.
 */
export function useAutoSpeakReply({
  botId,
  inGroup,
  currentBot,
  snap,
  showingSaved,
}: {
  botId?: string;
  inGroup: boolean;
  currentBot?: MobileBot;
  snap: MobileSnapshot | null;
  showingSaved: boolean;
}) {
  const navigation = useNavigation();
  const autoSpoken = useRef<string | null>(null);
  const autoSpokenBotId = useRef<string | null>(null);

  const speakFinishedReply = useCallback(() => {
    if (!botId || inGroup || !currentBot) return;
    const decision = nextAutoSpeakAction({
      botId: currentBot.id,
      autoSpeak: currentBot.autoSpeak,
      // An active call owns the speaker; the gate only seeds while it lasts.
      callActive: getCallSnapshot() !== null,
      focused: AppState.currentState === "active" && navigation.isFocused(),
      snapshotReady: snap?.botId === currentBot.id && !showingSaved,
      lastSpokenBotId: autoSpokenBotId.current,
      lastSpokenMessageId: autoSpoken.current,
      runStatus: snap?.run?.status,
      activeRuns: snap?.activeRuns,
      messages: snap?.messages ?? [],
    });
    if (decision.action === "seed") {
      autoSpokenBotId.current = currentBot.id;
      autoSpoken.current = decision.messageId;
      return;
    }
    if (decision.action !== "speak") return;
    autoSpokenBotId.current = currentBot.id;
    autoSpoken.current = decision.messageId;
    void speakText(decision.text, {
      botId: currentBot.id,
      speaker: {
        name: currentBot.name,
        color: resolvePersonaColorDef(currentBot.id, currentBot.color).hex,
      },
    }).catch(() => undefined);
  }, [
    botId,
    inGroup,
    currentBot,
    navigation,
    showingSaved,
    snap?.botId,
    snap?.messages,
    snap?.run?.status,
    snap?.activeRuns,
  ]);

  const speakFinishedReplyRef = useRef(speakFinishedReply);
  useLayoutEffect(() => {
    speakFinishedReplyRef.current = speakFinishedReply;
  }, [speakFinishedReply]);

  useEffect(() => {
    speakFinishedReply();
    const appState = AppState.addEventListener("change", speakFinishedReply);
    return () => appState.remove();
  }, [speakFinishedReply]);

  return speakFinishedReplyRef;
}

/** Reads the chat aloud from one message on, each bot reply in its speaker's voice. */
export function useSpeakMessages({
  visibleMessages,
  botId,
  members,
  displayName,
  mentionBots,
}: {
  visibleMessages: MobileMessage[];
  botId?: string;
  members: MobileSnapshot["members"] | undefined;
  displayName?: string;
  mentionBots: MobileBot[];
}) {
  const { t } = useLingui();
  const router = useRouter();
  return useCallback(
    (message: MobileMessage) => {
      // An active call owns the speaker; a manual read must not cut into it.
      if (getCallSnapshot()) return;
      const startIndex = visibleMessages.findIndex((candidate) => candidate.id === message.id);
      const fromHere = startIndex === -1 ? [message] : visibleMessages.slice(startIndex);
      const items = fromHere.flatMap((candidate) => {
        if (candidate.role !== "bot") return [];
        const text = speakableMessageText(candidate);
        if (!text) return [];
        const speakerBotId = candidate.botId ?? botId ?? members?.[0]?.botId ?? "";
        return [
          {
            text,
            botId: speakerBotId,
            messageId: candidate.id,
            speaker: {
              name: memberName(members, speakerBotId) ?? displayName,
              color: speakerColorFor(mentionBots, members, speakerBotId),
            },
          },
        ];
      });
      if (items.length === 0) return;
      void speakQueue(items)
        .then((spoken) => {
          if (!spoken)
            Alert.alert(t`Could not speak`, t`Add a voice provider in Voice settings.`, [
              { text: t`Cancel`, style: "cancel" },
              { text: t`Open Voice`, onPress: () => router.push("/voice") },
            ]);
        })
        .catch((err: unknown) => Alert.alert(t`Could not speak`, errorText(err, t`Try again.`)));
    },
    [botId, displayName, mentionBots, members, visibleMessages],
  );
}

/** Starts a voice call with the chat's bot, and answers when another bot's call put the caller through. */
export function useThreadVoiceCall({
  botId,
  readOnly,
  displayName,
  mentionBots,
  mentionBotsRef,
  shownThreadIdRef,
  activeBotId,
}: {
  botId?: string;
  readOnly: boolean;
  displayName?: string;
  mentionBots: MobileBot[];
  /** The newest bot list, read by a call that outlives renders. */
  mentionBotsRef: RefObject<MobileBot[]>;
  /** The open bot's chat on screen, which the loaded chat knows before the bot list does. */
  shownThreadIdRef: RefObject<string | undefined>;
  /** The bot whose chat is open now. */
  activeBotId: RefObject<string | undefined>;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const navigation = useNavigation();
  const voiceCallStarting = useRef(false);
  const focusGeneration = useRef(0);

  /** A bot the caller was put through to answers ("Max here. Hi Riley."); a fresh call opens with hello. */
  function callGreeting(botName: string, callerName: string | undefined, switchedHere: boolean) {
    if (switchedHere) {
      return callerName
        ? t`${ph({ bot: botName })} here. Hi ${ph({ name: callerName })}.`
        : t`${ph({ bot: botName })} here.`;
    }
    return callerName
      ? t`Hello ${ph({ name: callerName })}, ${ph({ bot: botName })} here.`
      : t`Hello, ${ph({ bot: botName })} here.`;
  }

  /**
   * `switchedHere`: the caller asked another bot to put them through, so this bot answers.
   * `setupSession`: the session the call belongs to. The checks below wait on the server; a
   * sign-in to another account meanwhile must not start this account's call with the new session.
   */
  async function startVoiceCall(switchedHere = false, setupSession = currentSessionGeneration()) {
    if (readOnly || !navigation.isFocused() || getCallSnapshot()) return;
    const generation = focusGeneration.current;
    const targetBotId = botId;
    if (!targetBotId || voiceCallStarting.current) return;
    voiceCallStarting.current = true;
    // The chooser and planner must agree even if a failed request would succeed on retry.
    let statusRead: Promise<VoiceStatus> | undefined;
    const loadVoiceStatus = () => (statusRead ??= rpc("voice/status"));
    const spaceId = selectedSpaceId();
    // A late answer must not act on another chat or a newer sign-in.
    const stillHere = () =>
      generation === focusGeneration.current &&
      navigation.isFocused() &&
      activeBotId.current === targetBotId &&
      setupSession === currentSessionGeneration() &&
      selectedSpaceId() === spaceId &&
      !getCallSnapshot();
    try {
      const confirmation = await bestEffort("read voice choice", needsDeviceVoiceConfirmation());
      // An unreadable preference cannot authorize hosted reply playback, even if storage recovers mid-call.
      let forceDevice = confirmation === undefined;
      if (confirmation) {
        const status = await bestEffort("check for included live voice", loadVoiceStatus());
        if (!stillHere()) return;
        if (status?.included === "active" && status.realtime) {
          const choice = await new Promise<boolean | null>((resolve) => {
            Alert.alert(
              t`Choose a voice for calls`,
              t`Cloud default offers better voice quality. This device speaks replies locally, but call audio may still be sent for transcription.`,
              [
                { text: cloudDefaultLabel(), onPress: () => resolve(false) },
                { text: t`This device`, onPress: () => resolve(true) },
                { text: t`Cancel`, style: "cancel", onPress: () => resolve(null) },
              ],
            );
          });
          if (choice === null || !stillHere()) return;
          if (!choice) {
            // Another client may have changed the account default while the alert was open.
            statusRead = rpc("voice/status");
            const current = await statusRead;
            if (!stillHere()) return;
            if (current.included !== "active" || !current.realtime) {
              Alert.alert(t`Could not start the call`, t`Voice settings changed. Try again.`);
              return;
            }
          }
          await saveDeviceVoiceEnabled(choice);
          forceDevice = choice;
        }
      }
      // Only the regular voice greeting needs the profile. A live call can connect without it.
      const profile = loadCallCallerName(() => rpc("me"));
      const {
        autoLanguage,
        autoLanguageChoices,
        result: { plan, greet, callerName },
      } = await setupWithCallAutoLanguage(async (autoLanguage) => {
        const [plan, greet] = await Promise.all([
          resolveVoiceCallPlan({
            autoLanguage,
            loadDeviceVoiceEnabled: forceDevice ? async () => true : loadDeviceVoiceEnabled,
            loadTinyAsrEnabled: async () =>
              isTinyAsrNativeAvailable() && (await loadTinyAsrEnabled()),
            dictationAvailable,
            loadVoiceStatus,
          }),
          loadCallGreetingEnabled().catch(() => true),
        ]);
        const live = plan.kind === "provider" && plan.realtime;
        return { plan, greet, callerName: live || !greet ? undefined : await profile };
      });
      if (!stillHere()) return;
      if (plan.kind === "settings" || plan.kind === "dictation") {
        // The call read the selected Space's own voice when it has one, so open that copy.
        const overrides = spaceId
          ? await bestEffort(
              "voice call: read Space overrides",
              captureApiRequestContext(spaceId).then((requestContext) =>
                rpc("spaceSettings/overrides", undefined, { requestContext }),
              ),
            )
          : undefined;
        if (!stillHere()) return;
        const voiceRoute = overrides?.includes("voice")
          ? ({ pathname: "/voice", params: { spaceId } } as const)
          : "/voice";
        const openVoice = (route: typeof voiceRoute) => () => {
          if (stillHere()) router.push(route);
        };
        const separateLanguageSetting =
          plan.kind === "dictation" && autoLanguage && voiceRoute !== "/voice";
        Alert.alert(
          plan.kind === "settings" ? t`Connect a voice provider` : t`Calls need transcription`,
          plan.kind === "settings"
            ? t`Voice calls work best with a connected voice provider in Voice settings.`
            : autoLanguage
              ? autoLanguageNeedsTranscription()
              : t`Allow speech recognition in Settings, or connect a voice provider that transcribes.`,
          [
            { text: t`Not now`, style: "cancel" },
            ...(separateLanguageSetting
              ? [{ text: t`This device`, onPress: openVoice("/voice") }]
              : []),
            { text: t`Open Voice`, onPress: openVoice(voiceRoute) },
          ],
        );
        return;
      }
      const botName = displayName ?? t`Bot`;
      // The call keeps the Space it starts in: an organization or Space switch mid-call must
      // not move its turns, speech or hang-up to another Space.
      const requestContext: ApiRequestContext = await captureApiRequestContext(spaceId);
      if (!stillHere()) return;
      const startedCallId = startCall({
        botId: targetBotId,
        botName,
        botColor: mentionBots.find((bot) => bot.id === targetBotId)?.color,
        botAvatarSet: mentionBots.find((bot) => bot.id === targetBotId)?.avatarSet,
        deviceOnly: plan.kind === "device",
        transcribe: plan.transcribe,
        realtime: plan.kind === "provider" && plan.realtime === true,
        realtimeOnly: plan.kind === "provider" && plan.realtimeOnly === true,
        autoLanguage,
        autoLanguageChoices,
        greeting: greet ? callGreeting(botName, callerName, switchedHere) : undefined,
        session: setupSession,
        requestContext,
        threadId:
          shownThreadIdRef.current ??
          mentionBotsRef.current.find((bot) => bot.id === targetBotId)?.threadId,
        switchBot: (text) => {
          const target = findSwitchTarget(text, mentionBotsRef.current);
          if (!target || target.id === targetBotId) return undefined;
          return { name: target.name, ring: () => openBotChat(target, true) };
        },
      });
      if (!startedCallId) return;
      if (plan.kind === "device" && !plan.transcribe) {
        // Once playback is fixed to the device, a recovered status can enable transcription only.
        void probeProviderTranscribe(() => rpc("voice/status"))
          .then((enabled) => {
            if (enabled) setCallProviderTranscribe(true, startedCallId);
          })
          .catch(() => undefined);
      }
    } catch (err) {
      // A failed check is not missing setup: show why instead of opening Voice settings.
      if (stillHere()) {
        Alert.alert(t`Could not start the call`, errorText(err, t`Try again.`));
      }
    } finally {
      if (generation === focusGeneration.current) voiceCallStarting.current = false;
    }
  }

  /** Opens another bot's chat in place of this one, ringing it when the switch came from a call. */
  function openBotChat(target: MobileBot, ring: boolean): void {
    if (ring) ringOnArrival(target.id, currentSessionGeneration());
    router.replace({ pathname: "/thread", params: { botId: target.id, name: target.name } });
  }

  // The shortcut can arrive long after this chat opened, e.g. once an archived chat is restored.
  const startVoiceCallRef = useRef(startVoiceCall);
  useLayoutEffect(() => {
    startVoiceCallRef.current = startVoiceCall;
  });

  // A read-only chat leaves the request waiting until it is restored.
  useFocusEffect(
    useCallback(() => {
      if (!botId || readOnly) return;
      const unsubscribe = onShortcutVoiceChat(() => {
        if (takeShortcutVoiceChat(botId)) void startVoiceCallRef.current();
      });
      const session = currentSessionGeneration();
      if (takeRingOnArrival(botId, session)) {
        void startVoiceCallRef.current(true, session);
      } else if (takeShortcutVoiceChat(botId)) {
        void startVoiceCallRef.current(false, session);
      }
      return () => {
        focusGeneration.current++;
        voiceCallStarting.current = false;
        unsubscribe();
      };
    }, [botId, readOnly]),
  );

  return { startVoiceCall, openBotChat };
}
