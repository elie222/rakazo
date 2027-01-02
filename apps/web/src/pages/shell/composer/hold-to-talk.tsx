import { useLingui } from "@lingui/react/macro";
import { useNow, useTimeout } from "@rakazo/chat-ui/hooks";
import { Button, cn } from "@rakazo/ui-web";
import { ArrowUp, Check, ChevronUp, Lock, Mic, Trash2 } from "lucide-react";
import type { PointerEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { IconTooltip } from "../../../components/IconTooltip";
import { dictation, recognitionLanguage } from "../../../lib/calls/dictation";
import {
  defaultLocalTranscriptionEngine,
  localTranscriptionModel,
  localTranscriptionPrompted,
} from "../../../lib/calls/tinyasr-preference";
import { beginDraftDictation } from "../../../lib/composer/composer-draft";
import { desktopBridge } from "../../../lib/platform/desktop";
import { TinyAsrSetupDialog } from "./TinyAsrSetupDialog";

/** How far the finger travels up before the recording locks hands-free. */
export const LOCK_DISTANCE_PX = 64;
/** A press shorter than this is a tap: nothing was said, so it only shows the hint. */
export const TAP_MS = 350;
const HINT_MS = 2_500;

type Recording = { locked: boolean; startedAt: number; startedWithDraft: boolean } | null;

/**
 * Telegram-style dictation: hold to talk and release to send the text; slide up
 * while holding to lock, then send or discard by hand. Keyboard activation starts
 * locked, since a key cannot be held and slid.
 */
export function useHoldToTalk({
  draftKey,
  transcribe,
  hasDraft = false,
  disabled,
  onText,
}: {
  draftKey: string;
  transcribe?: boolean;
  hasDraft?: boolean;
  disabled?: boolean;
  onText: (text: string, reviewRequired: boolean) => void;
}) {
  const { t } = useLingui();
  const hint = hasDraft ? t`Hold to add to your draft` : t`Hold to talk, release to send`;
  const [recording, setRecording] = useState<Recording>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [lift, setLift] = useState(0);
  const [showTinyAsrSetup, setShowTinyAsrSetup] = useState(false);
  // A new object shows the notice for another HINT_MS.
  const [notice, setNotice] = useState<{ text: string } | null>(null);
  useTimeout(() => setNotice(null), notice ? HINT_MS : null, notice);
  const recordingRef = useRef(recording);
  const reviewRequired = useRef(false);
  const currentRecording = useRef<() => boolean>(undefined);
  const onTextRef = useRef(onText);
  useEffect(() => {
    onTextRef.current = onText;
  }, [onText]);
  /** Dictation reported listening for this recording, so a later idle means it ended. */
  const started = useRef(false);
  const gesture = useRef<{ pointerId: number; startY: number; startedAt: number } | null>(null);

  const showNotice = useCallback((text: string) => setNotice({ text }), []);

  useEffect(
    () =>
      dictation.subscribe((snapshot) => {
        if (!recordingRef.current) return;
        if (snapshot.status === "listening") started.current = true;
        setTranscript(snapshot.transcript);
        setTranscribing(snapshot.status === "transcribing");
        if (snapshot.status !== "idle" || !started.current) return;
        started.current = false;
        gesture.current = null;
        recordingRef.current = null;
        setRecording(null);
        setTranscribing(false);
        setLift(0);
        if (snapshot.error) showNotice(snapshot.error);
        if (snapshot.permissionDenied && snapshot.transcript && currentRecording.current?.())
          onTextRef.current(snapshot.transcript, true);
      }),
    [showNotice],
  );

  useEffect(
    () => () => {
      // Words already on their way to the server were meant to be kept, so only a recording
      // still listening is cancelled; `onText` decides where late words go.
      if (recordingRef.current && dictation.state.status !== "transcribing")
        dictation.stop("cancel");
    },
    [],
  );

  const start = useCallback(
    (locked: boolean) => {
      started.current = false;
      setNotice(null);
      setTranscript("");
      const next = { locked, startedAt: Date.now(), startedWithDraft: hasDraft };
      reviewRequired.current = hasDraft;
      recordingRef.current = next;
      setRecording(next);
      const current = beginDraftDictation(draftKey);
      currentRecording.current = current;
      void dictation.listen({
        mode: "hold",
        transcribe,
        onFinal: (text) => {
          if (current()) onTextRef.current(text, reviewRequired.current);
        },
      });
    },
    [draftKey, transcribe, hasDraft],
  );

  const submit = useCallback(() => {
    if (!recordingRef.current) return;
    reviewRequired.current ||= hasDraft;
    dictation.submitHold();
  }, [hasDraft]);

  const cancel = useCallback(() => {
    gesture.current = null;
    started.current = false;
    recordingRef.current = null;
    setRecording(null);
    setTranscribing(false);
    setLift(0);
    dictation.stop("cancel");
  }, []);

  useEffect(
    () =>
      desktopBridge()?.background?.onHidden(() => {
        // As when leaving the chat: words already being transcribed are kept.
        if (recordingRef.current && dictation.state.status !== "transcribing") cancel();
      }),
    [cancel],
  );

  const lock = useCallback(() => {
    gesture.current = null;
    setLift(0);
    const current = recordingRef.current;
    if (!current) return;
    const next = { ...current, locked: true };
    recordingRef.current = next;
    setRecording(next);
  }, []);

  const needsTinyAsrChoice = useCallback(() => {
    const engine = defaultLocalTranscriptionEngine;
    return (
      !transcribe &&
      engine.isSupported() &&
      localTranscriptionModel.get() === "system" &&
      !localTranscriptionPrompted.get() &&
      engine.estimateDownloadMb(recognitionLanguage()) !== null
    );
  }, [transcribe]);

  const startHandsFree = useCallback(() => {
    if (disabled || recordingRef.current) return;
    if (needsTinyAsrChoice()) {
      setShowTinyAsrSetup(true);
      return;
    }
    start(true);
  }, [disabled, needsTinyAsrChoice, start]);

  return {
    hasDraft: hasDraft || Boolean(recording?.startedWithDraft),
    hint,
    recording,
    transcribing,
    transcript,
    lift,
    notice: notice?.text ?? null,
    showTinyAsrSetup,
    closeTinyAsrSetup: () => setShowTinyAsrSetup(false),
    onTinyAsrReady: () => {
      // The model can finish downloading after the window went to the tray.
      if (desktopBridge()?.background && document.visibilityState !== "visible") return;
      start(true);
    },
    submit,
    cancel,
    startHandsFree,
    buttonProps: {
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
        if (disabled || event.button !== 0 || recordingRef.current) return;
        event.preventDefault();
        if (needsTinyAsrChoice()) {
          setShowTinyAsrSetup(true);
          return;
        }
        event.currentTarget.setPointerCapture?.(event.pointerId);
        gesture.current = {
          pointerId: event.pointerId,
          startY: event.clientY,
          startedAt: Date.now(),
        };
        start(false);
      },
      onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
        const hold = gesture.current;
        if (
          !hold ||
          hold.pointerId !== event.pointerId ||
          !recordingRef.current ||
          recordingRef.current.locked
        )
          return;
        const travel = Math.max(0, hold.startY - event.clientY);
        if (travel >= LOCK_DISTANCE_PX) {
          lock();
          return;
        }
        setLift(travel);
      },
      onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
        const hold = gesture.current;
        if (!hold || hold.pointerId !== event.pointerId) return;
        gesture.current = null;
        setLift(0);
        if (!recordingRef.current || recordingRef.current.locked) return;
        if (Date.now() - hold.startedAt < TAP_MS) {
          cancel();
          showNotice(hint);
          return;
        }
        submit();
      },
      onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => {
        if (!gesture.current || gesture.current.pointerId !== event.pointerId) return;
        gesture.current = null;
        if (!recordingRef.current?.locked) cancel();
      },
      onClick: (event: { detail: number }) => {
        // detail 0 is a keyboard press; pointer presses are handled above.
        if (event.detail === 0) startHandsFree();
      },
      onContextMenu: (event: { preventDefault: () => void }) => event.preventDefault(),
    },
  };
}

function useSeconds(since: number): number {
  const now = useNow(500);
  return Math.max(0, Math.floor((now - since) / 1000));
}

/** Takes the text field's place while recording: a live dot, the time, and what was heard. */
export function HoldToTalkStrip({ talk }: { talk: ReturnType<typeof useHoldToTalk> }) {
  const { t } = useLingui();
  const startedAt = talk.recording?.startedAt ?? Date.now();
  const seconds = useSeconds(startedAt);
  if (!talk.recording) return null;
  const hint = talk.transcribing
    ? t`Transcribing…`
    : talk.recording.locked
      ? t`Listening…`
      : t`Slide up to lock`;
  return (
    <div
      data-testid="hold-to-talk-strip"
      className="flex min-h-6 min-w-0 flex-1 items-center gap-2.5 py-0.5 text-body"
    >
      <span
        aria-hidden="true"
        className="size-2 shrink-0 animate-pulse rounded-full bg-destructive"
      />
      <span className="shrink-0 tabular-nums text-foreground/80">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </span>
      <span
        className={cn("truncate", talk.transcript ? "text-foreground" : "text-muted-foreground")}
        dir="auto"
        aria-live="polite"
      >
        {talk.transcript || hint}
      </span>
    </div>
  );
}

/** The microphone button, plus the lock target above it and Cancel/Send once locked. */
export function HoldToTalkControls({
  talk,
  disabled,
}: {
  talk: ReturnType<typeof useHoldToTalk>;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const { recording } = talk;
  if (recording?.locked) {
    return (
      <>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t`Discard recording`}
          onClick={talk.cancel}
          className="shrink-0 rounded-full text-muted-foreground hover:text-foreground"
        >
          <Trash2 size={16} strokeWidth={1.8} />
        </Button>
        <Button
          size="icon"
          aria-label={talk.hasDraft ? t`Add to draft` : t`Send recording`}
          disabled={talk.transcribing}
          onClick={talk.submit}
          className="shrink-0 rounded-full shadow-sm"
        >
          {talk.hasDraft ? <Check size={16} /> : <ArrowUp size={16} strokeWidth={2.2} />}
        </Button>
      </>
    );
  }
  return (
    <span className="relative inline-flex">
      {recording ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-full start-1/2 mb-3 flex flex-col items-center gap-0.5 rounded-full border border-border bg-card px-2 py-2 text-muted-foreground shadow-md transition-transform"
          style={{ transform: `translate(-50%, ${-talk.lift}px)` }}
        >
          <Lock size={14} strokeWidth={1.8} />
          <ChevronUp size={14} strokeWidth={1.8} className="animate-bounce" />
        </span>
      ) : null}
      {talk.notice && !recording ? (
        <span
          role="status"
          className="pointer-events-none absolute bottom-full end-0 mb-2 w-max max-w-64 rounded-lg border border-border bg-card px-2.5 py-1.5 text-label text-foreground shadow-md"
        >
          {talk.notice}
        </span>
      ) : null}
      <IconTooltip label={talk.hint}>
        <Button
          variant="outline"
          size="icon"
          aria-label={t`Hold to talk`}
          disabled={disabled}
          {...talk.buttonProps}
          className={cn(
            "shrink-0 touch-none select-none rounded-full text-foreground/75 [-webkit-touch-callout:none]",
            // The pointer is over the button while holding, so the outline variant's hover
            // colours (a grey fill in dark, dark text) must not win over the recording red.
            recording &&
              "scale-125 border-destructive-fill bg-destructive-fill text-destructive-foreground hover:bg-destructive-fill hover:text-destructive-foreground dark:hover:bg-destructive-fill",
          )}
        >
          <Mic size={16} strokeWidth={1.8} />
        </Button>
      </IconTooltip>
      {talk.showTinyAsrSetup ? (
        <TinyAsrSetupDialog onClose={talk.closeTinyAsrSetup} onReady={talk.onTinyAsrReady} />
      ) : null}
    </span>
  );
}
