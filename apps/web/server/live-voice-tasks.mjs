import { performance } from "node:perf_hooks";

const RESULT_PAUSE_MS = 650;
const MAX_REQUEST_CHARS = 4_000;
const MAX_RESULT_CHARS = 6_000;
const SPEECH_RMS = 450;

function containsSpeech(frame) {
  let energy = 0;
  for (let offset = 0; offset < frame.length; offset += 2) {
    const sample = frame.readInt16LE(offset);
    energy += sample * sample;
  }
  return energy > (frame.length / 2) * SPEECH_RMS ** 2;
}

/** Runs the current call's newest task without blocking its audio path. */
export function createLiveVoiceTasks(bot, { deliver, discard, status }, pauseMs = RESULT_PAUSE_MS) {
  const retired = new Set();
  let latestRequest;
  let current;
  let flushTimer;
  let lastSpeech = -Infinity;
  let revision = 0;
  let closed = false;

  function clearFlush() {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }

  async function flush() {
    clearFlush();
    const task = current;
    if (!task?.result || closed) return;
    const wait = pauseMs - (performance.now() - lastSpeech);
    if (wait > 0) {
      flushTimer = setTimeout(() => void flush(), wait);
      return;
    }
    current = undefined;
    try {
      const accepted = await deliver({ id: task.id, text: task.result });
      if (accepted === false) throw new Error("Voice task result was not accepted");
      if (!closed && task.revision === revision) status(task.outcome);
    } catch {
      if (!closed && task.revision === revision)
        status("error", "语音暂时播报失败，请查看 Rakazo 聊天。");
    }
  }

  function settle(task, outcome, result) {
    if (closed || current !== task) return;
    task.outcome = outcome;
    task.result = result.slice(0, MAX_RESULT_CHARS);
    void flush();
  }

  return {
    pushAudio(frame) {
      if (!closed && containsSpeech(frame)) lastSpeech = performance.now();
    },
    request({ id, text }) {
      if (closed || typeof id !== "string" || !id || id.length > 256 || typeof text !== "string")
        return;
      const input = text.trim().slice(0, MAX_REQUEST_CHARS);
      if (!input || retired.has(id) || (latestRequest?.id === id && latestRequest.input === input))
        return;
      if (latestRequest && latestRequest.id !== id) retired.add(latestRequest.id);
      latestRequest = { id, input };

      clearFlush();
      const previous = current;
      const task = { id, revision: ++revision, controller: new AbortController() };
      current = task;
      previous?.controller.abort();
      if (previous && id !== previous.id) discard(previous.id);
      status("working");
      void Promise.resolve()
        .then(() => {
          task.controller.signal.throwIfAborted();
          return bot.run({ text: input, signal: task.controller.signal });
        })
        .then((result) => {
          const text = typeof result === "string" ? result.trim() : "";
          if (text) settle(task, "done", text);
          else settle(task, "error", "后台任务结束了，但没有可播报的结果。请查看聊天。");
        })
        .catch(() =>
          settle(task, "error", "后台任务没有完成。请查看 Rakazo 聊天，或者重新试一下。"),
        );
    },
    close() {
      closed = true;
      clearFlush();
      current?.controller.abort();
      current = undefined;
      retired.clear();
      latestRequest = undefined;
    },
  };
}
