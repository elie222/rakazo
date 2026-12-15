import type { Bot } from "@rakazo/contracts";
import { messageTextFits } from "@rakazo/contracts";
import type { Recording, RecordingStore } from "@rakazo/core";
import {
  ClientError,
  emptyRecording,
  LocalRecording,
  newRecording,
  parseMessagingCommand,
  transcriptTime,
} from "@rakazo/core";
import { useEffect, useRef, useState } from "react";
import { useTimeout } from "./hooks.js";

export type MeetingBot = Pick<Bot, "id" | "spaceId" | "threadId" | "name" | "conversationMode">;
export type MeetingMessage = {
  botId: string;
  expectedThreadId: string;
  clientNonce: string;
  text: string;
};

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
  const [stage, setPhase] = useState<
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
  const [submitWhenReady, setSubmitWhenReady] = useState(false);
  const phase = stage === "stopped" && submitWhenReady && state.transcribing ? "saving" : stage;
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let opened: RecordingStore | undefined;
    setPhase("loading");
    setRecords([]);
    setState(emptyRecording);
    setProblem(undefined);
    setSubmitWhenReady(false);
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
      void Promise.resolve(pending).then(() => {
        unlock?.();
        opened?.close?.();
      });
      session.current = undefined;
    };
  }, [device]);

  function stop(submit = false) {
    const current = session.current;
    if (!current || !capture.current) return;
    capture.current.abort();
    capture.current = undefined;
    setSubmitWhenReady(submit);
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
    if (controller.signal.aborted) return;
    let created = false;
    try {
      await storage.create(record);
      created = true;
      if (controller.signal.aborted) return;
      setRecords((old) => [record, ...old]);
      await device.capture(controller.signal, current, interrupt);
      if (!controller.signal.aborted) setPhase("recording");
    } catch (error) {
      if (controller.signal.aborted) return;
      setProblem(
        error instanceof ClientError && error.code === "MICROPHONE_BUSY"
          ? "busy"
          : created
            ? "microphone"
            : "storage",
      );
      stop();
    }
  }

  // A permission grant or a running timer is not proof that the microphone is delivering audio.
  useTimeout(interrupt, phase === "recording" && foreground ? 5000 : null, state.savedMs);

  function submit() {
    const record = session.current?.record;
    if (
      bot &&
      record &&
      record.botId === bot.id &&
      record.spaceId === bot.spaceId &&
      record.threadId === bot.threadId &&
      state.complete &&
      state.text &&
      messageTextFits(state.text)
    ) {
      send({
        botId: bot.id,
        expectedThreadId: record.threadId,
        clientNonce: record.id,
        // Quote spoken commands so the chat treats them as meeting content.
        text: parseMessagingCommand(state.text) ? `> ${state.text}` : state.text,
      });
    }
  }
  useEffect(() => {
    if (phase !== "stopped" || !submitWhenReady) return;
    setSubmitWhenReady(false);
    if (state.complete) submit();
  }, [phase, submitWhenReady, state]);

  async function back(remove = false) {
    const current = session.current;
    if (!current) return;
    setSubmitWhenReady(false);
    await current.close();
    if (remove) {
      try {
        await store.current?.remove(current.record.id);
        setRecords((old) => old.filter((record) => record.id !== current.record.id));
      } catch {
        setProblem("storage");
        return;
      }
    }
    release.current?.();
    release.current = undefined;
    session.current = undefined;
    setProblem(undefined);
    setState(emptyRecording);
    setPhase("ready");
  }

  async function download() {
    if (!session.current) return;
    setExporting(true);
    try {
      await device.download(session.current);
    } catch {
      setProblem("export");
    } finally {
      setExporting(false);
    }
  }
  const capturing = phase === "recording" || phase === "starting";
  const tooLong = !messageTextFits(state.text);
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
    interrupt,
    back,
    submit,
    download,
    exporting,
    needsRetry:
      Boolean(bot) &&
      (state.paused ||
        (phase === "stopped" &&
          !state.complete &&
          !state.transcribing &&
          state.savedMs > 0 &&
          !state.storageFailed)),
    retry: () => bot && session.current?.retry(),
    duration: transcriptTime(state.savedMs),
    tooLong,
    capturing,
    canSend: Boolean(bot && state.complete && state.text && !tooLong),
    active: capturing || phase === "saving",
  };
}
