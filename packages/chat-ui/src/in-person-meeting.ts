import type { Bot } from "@rakazo/contracts";
import { messageTextFits } from "@rakazo/contracts";
import type { Recording, RecordingStore } from "@rakazo/core";
import { emptyRecording, LocalRecording, newRecording, transcriptTime } from "@rakazo/core";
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
  bot: MeetingBot,
  device: MeetingDevice,
  send: (message: MeetingMessage) => void,
  foreground = true,
) {
  const [records, setRecords] = useState<Recording[]>([]);
  const [phase, setPhase] = useState<
    "loading" | "ready" | "starting" | "recording" | "saving" | "stopped"
  >("loading");
  const [problem, setProblem] = useState<"storage" | "microphone" | "interrupted" | "export">();
  const [state, setState] = useState(emptyRecording);
  const store = useRef<RecordingStore | undefined>(undefined);
  const session = useRef<LocalRecording | undefined>(undefined);
  const capture = useRef<AbortController | undefined>(undefined);
  const submitWhenReady = useRef(false);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let opened: RecordingStore | undefined;
    setPhase("loading");
    setRecords([]);
    setState(emptyRecording);
    setProblem(undefined);
    submitWhenReady.current = false;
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
      if (pending) void pending.then(() => opened?.close?.());
      else opened?.close?.();
      session.current = undefined;
    };
  }, [device]);

  function stop(submit = false) {
    const current = session.current;
    if (!current || !capture.current) return;
    capture.current.abort();
    capture.current = undefined;
    submitWhenReady.current = submit;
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
    const record = saved ?? newRecording(bot.threadId);
    const current = new LocalRecording(record, storage, device.transcribe, (next) => {
      if (session.current !== current) return;
      setState(next);
      if (next.storageFailed) stop();
    });
    session.current = current;
    setState(emptyRecording);
    setProblem(undefined);
    setPhase(saved ? "loading" : "starting");
    if (saved) {
      try {
        await current.recover();
      } catch {
        setProblem("storage");
      }
      if (session.current === current) setPhase("stopped");
      return;
    }
    const controller = new AbortController();
    capture.current = controller;
    let created = false;
    try {
      await storage.create(record);
      created = true;
      if (controller.signal.aborted) return;
      setRecords((old) => [record, ...old]);
      await device.capture(controller.signal, current, interrupt);
      if (!controller.signal.aborted) setPhase("recording");
    } catch {
      if (controller.signal.aborted) return;
      setProblem(created ? "microphone" : "storage");
      stop();
    }
  }

  // A permission grant or a running timer is not proof that the microphone is delivering audio.
  useTimeout(interrupt, phase === "recording" && foreground ? 5000 : null, state.savedMs);

  function submit() {
    const record = session.current?.record;
    if (record && state.complete && state.text && messageTextFits(state.text)) {
      send({
        botId: bot.id,
        expectedThreadId: record.threadId,
        clientNonce: record.id,
        text: state.text,
      });
    }
  }
  useEffect(() => {
    if (phase !== "stopped" || !submitWhenReady.current) return;
    if (state.paused || state.storageFailed) submitWhenReady.current = false;
    if (!state.complete) return;
    submitWhenReady.current = false;
    submit();
  }, [phase, state]);

  async function back(remove = false) {
    const current = session.current;
    if (!current) return;
    submitWhenReady.current = false;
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
  return {
    ...state,
    records,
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
      state.paused ||
      (phase === "stopped" &&
        !state.complete &&
        !state.transcribing &&
        state.savedMs > 0 &&
        !state.storageFailed),
    retry: () => session.current?.retry(),
    duration: transcriptTime(state.savedMs),
    tooLong: !messageTextFits(state.text),
    active: phase === "recording" || phase === "starting" || phase === "saving",
  };
}
