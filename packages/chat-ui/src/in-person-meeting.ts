import { messageTextFits, THREAD_MESSAGE_TEXT_MAX_LENGTH } from "@rakazo/contracts";
import type { meetingDestination, Recording, RecordingStore } from "@rakazo/core";
import {
  ClientError,
  emptyRecording,
  LocalRecording,
  meetingTranscriptMessage,
  newRecording,
  sliceWellFormed,
  transcriptTime,
} from "@rakazo/core";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useTimeout } from "./hooks.js";

export type MeetingBot = ReturnType<typeof meetingDestination>;
export type MeetingMessage = {
  botId: string;
  expectedThreadId: string;
  clientNonce: string;
  meetingTranscript: string;
};

// Keep each part on the transcript path. Retrying after a partial send reuses the
// same nonce for each offset, so a lost acknowledgement cannot duplicate a part.
export async function sendMeetingTranscript(
  message: MeetingMessage,
  send: (part: MeetingMessage) => Promise<unknown>,
) {
  const text = message.meetingTranscript;
  for (let offset = 0; offset < text.length; ) {
    const remaining = text.slice(offset);
    let part = sliceWellFormed(remaining, THREAD_MESSAGE_TEXT_MAX_LENGTH);
    while (!messageTextFits(meetingTranscriptMessage(part))) {
      part = sliceWellFormed(part, Math.floor(part.length / 2));
    }
    if (part.length < remaining.length) {
      const space = part.lastIndexOf(" ");
      if (space > part.length / 2) part = part.slice(0, space + 1);
    }
    if (part.trim())
      await send({
        ...message,
        meetingTranscript: part,
        clientNonce: offset ? `${message.clientNonce}:${offset}` : message.clientNonce,
      });
    offset += part.length;
  }
}

export type MeetingDevice = {
  open: () => Promise<RecordingStore>;
  capture: (
    signal: AbortSignal,
    recording: LocalRecording,
    interrupted: () => void,
  ) => Promise<void>;
  transcribe: (wav: Uint8Array, signal: AbortSignal) => Promise<string>;
  download: (recording: LocalRecording) => Promise<void>;
};

export function useInPersonMeeting(
  bot: MeetingBot | undefined,
  device: MeetingDevice,
  send: (message: MeetingMessage) => void,
  foreground = true,
) {
  const [records, setRecords] = useState<Recording[]>([]);
  const [phase, setPhase] = useState<
    "loading" | "ready" | "starting" | "recording" | "saving" | "stopped"
  >("loading");
  const [problem, setProblem] = useState<
    "storage" | "busy" | "locked" | "microphone" | "interrupted" | "export"
  >();
  const [state, setState] = useState(emptyRecording);
  const store = useRef<RecordingStore | undefined>(undefined);
  const session = useRef<LocalRecording | undefined>(undefined);
  const release = useRef<(() => void) | undefined>(undefined);
  const capture = useRef<AbortController | undefined>(undefined);
  const fileTask = useRef<Promise<unknown> | undefined>(undefined);
  const [sendAfterStop, setSendAfterStop] = useState<MeetingBot["conversationMode"]>();
  const [fileBusy, setFileBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let opened: RecordingStore | undefined;
    setPhase("loading");
    setSendAfterStop(undefined);
    setFileBusy(false);
    setRecords([]);
    setState(emptyRecording);
    setProblem(undefined);
    void device
      .open()
      .then(async (storage) => {
        if (cancelled) return storage.close?.();
        opened = storage;
        const saved = await storage.list();
        if (cancelled) return;
        store.current = storage;
        setRecords(saved.sort((a, b) => b.started - a.started));
        setPhase("ready");
      })
      .catch(() => {
        if (!cancelled) setProblem("storage");
      });
    return () => {
      cancelled = true;
      capture.current?.abort();
      capture.current = undefined;
      store.current = undefined;
      const pending = session.current?.close();
      const unlock = release.current;
      release.current = undefined;
      void Promise.allSettled([pending, fileTask.current]).then(() => {
        unlock?.();
        opened?.close?.();
      });
      session.current = undefined;
      fileTask.current = undefined;
    };
  }, [device]);

  function stop() {
    const current = session.current;
    if (!current || !capture.current) return;
    capture.current.abort();
    capture.current = undefined;
    setPhase("saving");
    void current.finish().then(() => {
      if (session.current === current) setPhase("stopped");
    });
  }

  function interrupt() {
    if (!capture.current) return;
    setProblem("interrupted");
    stop();
  }

  async function open(saved?: Recording) {
    const storage = store.current;
    if (!storage || session.current) return;
    const record = saved ?? (bot && newRecording(bot));
    if (!record) return;
    const current = new LocalRecording(record, storage, device.transcribe, (next) => {
      if (session.current !== current) return;
      setState(next);
      if (next.storageFailed) stop();
    });
    session.current = current;
    setState(emptyRecording);
    setProblem(undefined);
    setPhase(saved ? "loading" : "starting");
    const controller = new AbortController();
    if (!saved) capture.current = controller;
    if (storage.claim) {
      try {
        const unlock = await storage.claim(record.id);
        if (session.current !== current) return unlock();
        release.current = unlock;
      } catch (error) {
        if (session.current !== current) return;
        capture.current = undefined;
        session.current = undefined;
        setProblem(error instanceof ClientError ? "locked" : "storage");
        setPhase("ready");
        return;
      }
    }
    if (saved) {
      try {
        await current.recover();
      } catch {
        setProblem("storage");
      }
      if (session.current === current) setPhase("stopped");
      return;
    }
    function abandonStart() {
      if (session.current !== current) return;
      capture.current = undefined;
      release.current?.();
      release.current = undefined;
      session.current = undefined;
      setPhase("ready");
    }
    if (controller.signal.aborted) return abandonStart();
    // Keep storage and the recording lock alive until an interrupted start is cleaned up.
    const creating = (async () => {
      await storage.create(record);
      if (!controller.signal.aborted) return true;
      await storage.remove(record.id);
      return false;
    })();
    fileTask.current = creating;
    try {
      if (!(await creating)) return abandonStart();
    } catch {
      if (session.current === current) setProblem("storage");
      return abandonStart();
    } finally {
      if (fileTask.current === creating) fileTask.current = undefined;
    }
    if (session.current !== current) return;
    setRecords((old) => [record, ...old]);
    if (controller.signal.aborted) return;
    try {
      await device.capture(controller.signal, current, interrupt);
      if (!controller.signal.aborted) setPhase("recording");
    } catch (error) {
      if (controller.signal.aborted) return;
      // Failed permission and busy starts create metadata before the first sample.
      capture.current = undefined;
      controller.abort();
      setPhase("saving");
      await current.close();
      if (session.current !== current) return;
      try {
        if (!(await storage.sizes(record.id)).length) {
          await storage.remove(record.id);
          setRecords((old) => old.filter((item) => item.id !== record.id));
        }
      } catch {
        setProblem("storage");
        setPhase("stopped");
        return;
      }
      if (session.current !== current) return;
      abandonStart();
      setProblem(
        error instanceof ClientError && error.code === "MICROPHONE_BUSY" ? "busy" : "microphone",
      );
    }
  }

  // A permission grant or a running timer is not proof that the microphone is delivering audio.
  useTimeout(interrupt, phase === "recording" && foreground ? 5000 : null, state.savedMs);

  const record = session.current?.record;
  const destinationChanged = Boolean(
    record &&
      bot &&
      (record.botId !== bot.id ||
        record.spaceId !== bot.spaceId ||
        record.threadId !== bot.threadId),
  );
  const canSend = Boolean(
    bot?.conversationMode &&
      record &&
      !destinationChanged &&
      state.complete &&
      state.text &&
      phase === "stopped",
  );
  function submit() {
    if (!canSend || !record || fileTask.current) return;
    send({
      botId: record.botId,
      expectedThreadId: record.threadId,
      clientNonce: record.id,
      meetingTranscript: state.text,
    });
  }

  const canStopAndSend =
    phase === "recording" && !!bot?.conversationMode && !destinationChanged && !state.paused;
  function stopAndSend() {
    if (!canStopAndSend || !capture.current) return;
    setSendAfterStop(bot.conversationMode);
    stop();
  }

  // Only a deliberate stop can send. Never resume a pending send after a retry or chat change.
  const waitingToSend = Boolean(
    sendAfterStop &&
      !destinationChanged &&
      bot?.conversationMode === sendAfterStop &&
      !state.paused &&
      !state.storageFailed,
  );
  const sendCompleted = useEffectEvent(submit);
  useEffect(() => {
    if (!sendAfterStop) return;
    if (waitingToSend && !(phase === "stopped" && state.complete)) return;
    setSendAfterStop(undefined);
    if (waitingToSend && canSend) sendCompleted();
  }, [sendAfterStop, waitingToSend, phase, state.complete, canSend]);

  async function fileAction(action: "back" | "delete" | "export") {
    const current = session.current;
    const storage = store.current;
    if (!current || !storage || fileTask.current) return;
    setFileBusy(true);
    const task = (async () => {
      if (action === "export") return device.download(current);
      await current.close();
      let failed = false;
      if (action === "delete") {
        try {
          await storage.remove(current.record.id);
        } catch {
          failed = true;
        }
      }
      if (session.current !== current) return;
      if (action === "delete" && !failed)
        setRecords((old) => old.filter((record) => record.id !== current.record.id));
      release.current?.();
      release.current = undefined;
      session.current = undefined;
      if (failed) {
        // Closing aborted the caption request. Recover only committed blocks, as after a restart.
        await open(current.record);
        if (store.current === storage) setProblem("storage");
        return;
      }
      setProblem(undefined);
      setState(emptyRecording);
      setPhase("ready");
    })().catch(() => {
      if (session.current === current) setProblem(action === "export" ? "export" : "storage");
    });
    fileTask.current = task;
    await task;
    if (fileTask.current === task) {
      fileTask.current = undefined;
      setFileBusy(false);
    }
  }
  const capturing = phase === "recording" || phase === "starting";
  return {
    ...state,
    records: bot
      ? records.filter(
          (r) => r.botId === bot.id && r.spaceId === bot.spaceId && r.threadId === bot.threadId,
        )
      : records,
    phase,
    problem,
    open,
    stop,
    stopAndSend,
    canStopAndSend,
    waitingToSend,
    cancelSend: () => setSendAfterStop(undefined),
    interrupt,
    back: (remove = false) => fileAction(remove ? "delete" : "back"),
    submit,
    download: () => fileAction("export"),
    fileBusy,
    needsRetry:
      Boolean(bot) &&
      (state.paused ||
        (phase === "stopped" &&
          !state.complete &&
          !state.transcribing &&
          state.savedMs > 0 &&
          !state.storageFailed)),
    retry: () => bot && !fileTask.current && session.current?.retry(),
    duration: transcriptTime(state.savedMs),
    multipart: canSend && !messageTextFits(meetingTranscriptMessage(state.text)),
    capturing,
    canSend,
    destinationChanged,
    audienceUnknown: Boolean(bot && !bot.conversationMode),
    active: capturing || phase === "saving" || waitingToSend,
  };
}
