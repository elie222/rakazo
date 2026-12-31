import { useLingui } from "@lingui/react/macro";
import {
  AiConsentBlocked,
  recognitionLocaleTag,
  requestDeadline,
  resolveTinyAsrTarget,
  VOICE_RESPONSE_TIMEOUT_MS,
  withAbort,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AppState } from "react-native";
import { captureApiRequestContext, rpc } from "../api/api";
import { currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";
import { resolveVoiceCallPlan } from "../calls/voice-call-entry";
import { deviceLanguage, getActiveUiLocale } from "../i18n/i18n";
import { loadDeviceVoiceEnabled } from "../voice/device-voice";
import * as dictation from "../voice/dictation";
import { ensureTinyAsrPackDownloaded, isTinyAsrNativeAvailable } from "../voice/tinyasr-models";
import {
  loadTinyAsrEnabled,
  loadTinyAsrPrompted,
  saveTinyAsrEnabled,
  saveTinyAsrPrompted,
} from "../voice/tinyasr-preference";
import { ensureVoiceConsent } from "../voice/voice";
import { microphonePermission, recordClip, transcribeClip } from "../voice/voice-clip";

/** A pause long enough to think in; one this long, or a mic that never hears anything, ends it. */
const DICTATION_PAUSE_MS = 30_000;

export type ComposerDictationStatus = "idle" | "listening" | "transcribing";

/** How long a session hidden during setup waits for the app to come back from a prompt. */
const RETURN_FROM_PROMPT_MS = 1_000;
const DICTATION_KEEP_AWAKE_TAG = "rakazo-dictation";

async function untilActive(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  let cleanup: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      if (timer !== undefined) clearTimeout(timer);
      subscription.remove();
      resolve();
    };
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") done();
    });
    cleanup = done;
    if (timeoutMs !== undefined) timer = setTimeout(done, timeoutMs);
  });
  if (!signal) return waiting;
  try {
    await withAbort(waiting, signal);
  } finally {
    cleanup?.();
  }
}

type Session = {
  cancel: AbortController;
  finish: () => void;
  /** Permissions are settled and the microphone is in use. */
  live: boolean;
  /** The clip is recorded and its transcription is in flight. */
  transcribing: boolean;
  /** The app is in the background while setup is still running. */
  hidden: boolean;
  /** Runs once the words are in, when the session ends without a cancel or a failure. */
  afterWords?: () => void;
};

/**
 * Tap to dictate into the message box, tap again to stop. It takes the same path a call would:
 * the phone's own recognizer when device voice is on, otherwise the connected voice provider.
 */
export function useComposerDictation({
  disabled,
  onWords,
}: {
  /** Something else owns the microphone, such as a call. */
  disabled: boolean;
  /**
   * The words heard so far: called live on-device, and once with `final` after a provider
   * transcribes, so those words are kept even if the box changed while recording.
   */
  onWords: (text: string, final?: boolean) => void;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const navigation = useNavigation();
  const [status, setStatus] = useState<ComposerDictationStatus>("idle");
  const session = useRef<Session | null>(null);
  const onWordsRef = useRef(onWords);
  onWordsRef.current = onWords;
  const levelListeners = useRef(new Set<(level: number) => void>());
  function reportLevel(mine: Session, level: number) {
    if (session.current !== mine) return;
    for (const listener of levelListeners.current) listener(level);
  }
  /** Follows the microphone's loudness from 0 to 1 while it is open. */
  const onLevel = useCallback((listener: (level: number) => void) => {
    levelListeners.current.add(listener);
    return () => {
      levelListeners.current.delete(listener);
    };
  }, []);

  function end(mine: Session) {
    if (session.current !== mine) return false;
    session.current = null;
    setStatus("idle");
    return true;
  }

  /** The microphone is closed. Blur and background must not drop the words still in flight. */
  function markTranscribing(mine: Session) {
    mine.live = false;
    mine.transcribing = true;
    setStatus("transcribing");
  }

  function cancel() {
    const mine = session.current;
    if (!mine) return;
    mine.cancel.abort();
    end(mine);
  }

  useEffect(() => {
    if (disabled) cancel();
  }, [disabled]);
  useEffect(() => cancel, []);
  // Keep the screen awake while listening so long dictations do not trigger auto-lock.
  useEffect(() => {
    if (status !== "listening") return;
    void bestEffort(
      "keep screen awake for dictation",
      activateKeepAwakeAsync(DICTATION_KEEP_AWAKE_TAG),
    );
    return () => {
      void bestEffort(
        "release dictation keep-awake",
        deactivateKeepAwake(DICTATION_KEEP_AWAKE_TAG),
      );
    };
  }, [status]);
  // A hidden composer must not keep listening: leaving the chat drops the session, while
  // backgrounding (such as a screen lock) stops the mic and keeps what was already heard.
  useEffect(() => {
    const unsubscribe = navigation.addListener("blur", () => {
      // Leaving the screen while the mic is open still cancels. A clip already being
      // transcribed is kept; unmount is what drops it if the composer goes away.
      if (session.current?.transcribing) return;
      cancel();
    });
    // Android reports a permission prompt as background, so during setup a background move only
    // marks the session; it is dropped unless the app is back in front before the mic opens.
    const appState = AppState.addEventListener("change", (state) => {
      const mine = session.current;
      if (!mine) return;
      if (state === "active") mine.hidden = false;
      else if (state === "background") {
        mine.hidden = true;
        if (mine.transcribing) return;
        if (mine.live) mine.finish();
      }
    });
    return () => {
      unsubscribe();
      appState.remove();
    };
  }, [navigation]);

  /** Opens the mic only for a session still current and in front; a hidden one is dropped. */
  async function goLive(mine: Session) {
    // A permission answer can land just before Android reports the app in front again.
    if (mine.hidden) await untilActive(RETURN_FROM_PROMPT_MS);
    if (session.current !== mine) return false;
    if (mine.hidden) {
      cancel();
      return false;
    }
    mine.live = true;
    return true;
  }

  async function start(mine: Session) {
    const plan = await resolveVoiceCallPlan(
      {
        loadDeviceVoiceEnabled,
        loadTinyAsrEnabled: async () => isTinyAsrNativeAvailable() && (await loadTinyAsrEnabled()),
        dictationAvailable: dictation.available,
        loadVoiceStatus: () => rpc("voice/status"),
      },
      "dictation",
    );
    if (session.current !== mine) return;
    if (plan.kind === "settings") {
      end(mine);
      router.push("/voice");
      return;
    }
    if (plan.kind === "dictation") {
      end(mine);
      Alert.alert(
        t`Could not dictate`,
        t`Allow speech recognition in Settings, or connect a voice provider that transcribes.`,
        [
          { text: t`Not now`, style: "cancel" },
          { text: t`Open Voice`, onPress: () => router.push("/voice") },
        ],
      );
      return;
    }
    if (plan.kind === "provider" && plan.transcribe) {
      const requestContext = await captureApiRequestContext();
      if (session.current !== mine) return;
      await ensureVoiceConsent(requestContext);
      if (session.current !== mine) return;
      // Ask for the microphone first: on Android its prompt reads as leaving the app.
      await microphonePermission(mine.cancel.signal);
      if (!(await goLive(mine))) return;
      const stopped = new AbortController();
      mine.finish = () => {
        stopped.abort();
        markTranscribing(mine);
      };
      const clip = await recordClip(mine.cancel.signal, stopped.signal, (level) =>
        reportLevel(mine, level),
      );
      if (session.current !== mine) return;
      // A sign-in to another account meanwhile must not send this audio with the old session.
      if (requestContext.sessionGeneration !== currentSessionGeneration()) {
        end(mine);
        return;
      }
      markTranscribing(mine);
      // The recording is already stopped; a second tap must not throw it away. A stalled
      // request ends at the deadline below.
      mine.finish = () => {};
      // If a screen lock ended the recording, wait until the app returns to the foreground so
      // OS suspension does not kill or time out the upload before the user unlocks.
      if (clip && mine.hidden) await untilActive(undefined, mine.cancel.signal);
      if (session.current !== mine || mine.cancel.signal.aborted) return;
      if (requestContext.sessionGeneration !== currentSessionGeneration()) {
        end(mine);
        return;
      }
      const deadline = requestDeadline(
        VOICE_RESPONSE_TIMEOUT_MS,
        t`Could not transcribe that.`,
        mine.cancel.signal,
      );
      let text = "";
      try {
        text = clip ? await transcribeClip(clip, deadline.signal, requestContext) : "";
      } catch (error) {
        // A stall surfaces as the deadline's own message; a cancel stays a cancel.
        throw deadline.signal.aborted && !mine.cancel.signal.aborted
          ? deadline.signal.reason
          : error;
      } finally {
        deadline.dispose();
      }
      if (!end(mine) || requestContext.sessionGeneration !== currentSessionGeneration()) return;
      if (text.trim()) onWordsRef.current(text.trim(), true);
      mine.afterWords?.();
      return;
    }
    const lang = recognitionLocaleTag(getActiveUiLocale(), await deviceLanguage());
    if (
      isTinyAsrNativeAvailable() &&
      !(await loadTinyAsrEnabled()) &&
      !(await loadTinyAsrPrompted())
    ) {
      const target = resolveTinyAsrTarget(lang);
      if (target) {
        const sizeMb = Math.round(target.pack.mb);
        const choice = await new Promise<"tinyasr" | "system" | "cancel">((resolve) => {
          Alert.alert(
            t`Offline dictation`,
            t`Download an offline speech model (~${sizeMb} MB) to transcribe on this device without Apple or Google speech. You can change this anytime in Voice settings.`,
            [
              { text: t`Cancel`, style: "cancel", onPress: () => resolve("cancel") },
              { text: t`Use system speech`, onPress: () => resolve("system") },
              { text: t`Download`, onPress: () => resolve("tinyasr") },
            ],
            { cancelable: true, onDismiss: () => resolve("cancel") },
          );
        });
        if (session.current !== mine || choice === "cancel") {
          end(mine);
          return;
        }
        if (choice === "system") {
          await saveTinyAsrPrompted(true);
        } else {
          markTranscribing(mine);
          try {
            await ensureTinyAsrPackDownloaded(target.pack.file);
            await saveTinyAsrEnabled(true);
            await saveTinyAsrPrompted(true);
            if (session.current !== mine) return;
            mine.transcribing = false;
            setStatus("listening");
          } catch (error) {
            if (end(mine)) {
              Alert.alert(
                t`Could not download the offline speech model`,
                errorText(error, t`Try again later.`),
              );
            }
            return;
          }
        }
      }
    }
    // The plan above already asked for speech recognition, so the microphone is next.
    if (!(await goLive(mine))) return;
    // A stop tap while the recognizer is still loading lands once it has started.
    let stopRequested = false;
    mine.finish = () => {
      stopRequested = true;
      dictation.finishListening();
    };
    await dictation.listen({
      lang,
      endpointMs: DICTATION_PAUSE_MS,
      signal: mine.cancel.signal,
      onInterim: (text) => {
        if (session.current === mine) onWordsRef.current(text);
      },
      onLevel: (level) => reportLevel(mine, level),
      onFinal: (text) => {
        if (!end(mine)) return;
        onWordsRef.current(text);
        mine.afterWords?.();
      },
      // Hearing nothing is not an error; a recognizer that broke is.
      onGiveUp: (reason) => {
        if (!end(mine)) return;
        if (reason === "failed") Alert.alert(t`Could not dictate`, t`Try again.`);
        else mine.afterWords?.();
      },
    });
    if (stopRequested && session.current === mine) dictation.finishListening();
  }

  function toggle() {
    if (session.current) {
      session.current.finish();
      return;
    }
    if (disabled) return;
    // Until the path is chosen, a second tap cancels.
    const mine: Session = {
      cancel: new AbortController(),
      finish: () => cancel(),
      live: false,
      transcribing: false,
      hidden: false,
    };
    session.current = mine;
    setStatus("listening");
    start(mine).catch((error: unknown) => {
      mine.cancel.abort();
      if (!end(mine) || error instanceof AiConsentBlocked) return;
      Alert.alert(t`Could not dictate`, errorText(error, t`Try again.`));
    });
  }

  /** Stops listening and keeps the words, then runs `then` once they are in. */
  function finish(then: () => void) {
    const mine = session.current;
    if (!mine) return;
    if (mine.live || mine.transcribing) {
      mine.afterWords = then;
      if (mine.live) mine.finish();
      return;
    }
    // Before the mic opens there are no words to wait for: drop the setup and go on.
    cancel();
    then();
  }

  return { status, toggle, finish, cancel, onLevel };
}
