import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { flush } from "@rakazo/core/test-async";
import { connectSiliconFlowLive, siliconflowLiveProvider } from "./siliconflow-live.mjs";

const silence = Buffer.alloc(640);
const speech = Buffer.alloc(640, Buffer.from([0x00, 0x08]));
const preRollSpeech = Buffer.alloc(640, Buffer.from([0x00, 0x01]));

function push(session, audio, count) {
  for (let index = 0; index < count; index++) session.pushAudio(audio);
}

function speak(session) {
  push(session, speech, 8);
  push(session, silence, 24);
}

function chatResponse(text) {
  const payload = Buffer.from(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\r\n\r\ndata: [DONE]\r\n\r\n`,
  );
  const split = payload.indexOf(Buffer.from(text)) + 1;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(payload.subarray(0, split));
      controller.enqueue(payload.subarray(split));
      controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

function toolCallResponse(deltas) {
  const frames = deltas.map(
    (delta) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [delta] } }] })}`,
  );
  return new Response([...frames, "data: [DONE]", ""].join("\n\n"));
}

function audioResponse(...chunks) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(Uint8Array.from(chunk));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "audio/pcm" } },
  );
}

function sessionFixture(request, config = {}, options = {}) {
  const events = new EventEmitter();
  const session = connectSiliconFlowLive(
    undefined,
    { apiKey: "fake-key", ...config },
    {
      ready: () => events.emit("ready"),
      audio: (audio) => events.emit("audio", Buffer.from(audio)),
      transcript: (transcript) => events.emit("transcript", transcript),
      interrupt: () => events.emit("interrupt"),
      task: (task) => events.emit("task", task),
      error: (message) => events.emit("error", new Error(message)),
      closed: () => events.emit("closed"),
    },
    options,
    request,
  );
  return { events, session };
}

function streamingFixture(request, options = {}) {
  let recognition;
  let closed = false;
  const frames = [];
  const fixture = sessionFixture(
    request,
    {},
    {
      ...options,
      connectRecognition(handlers) {
        recognition = handlers;
        return {
          pushAudio: (frame) => frames.push(frame),
          close: () => {
            closed = true;
          },
        };
      },
    },
  );
  return { ...fixture, recognition, frames, isClosed: () => closed };
}

test("streams ready microphone frames and answers only the latest finalized speech item", async (t) => {
  const requests = [];
  const { events, session, recognition, frames } = streamingFixture(async (url, options) => {
    const path = new URL(url).pathname;
    requests.push({ path, body: JSON.parse(options.body) });
    if (path === "/v1/chat/completions") return chatResponse("按修改后的要求。");
    if (path === "/v1/audio/speech") return audioResponse([1, 2]);
    throw new Error("Streaming recognition must not request a transcription file");
  });
  t.after(() => session.close());
  session.pushAudio(speech);
  assert.deepEqual(frames, []);
  const ready = once(events, "ready");
  recognition.ready();
  await ready;
  session.pushAudio(silence);
  session.pushAudio(speech);
  session.pushAudio(Buffer.alloc(100));
  assert.deepEqual(frames, [silence, speech]);

  recognition.speechStarted("first");
  recognition.speechStarted("correction");
  recognition.speechStarted("first");
  recognition.transcript("first", "原来的要求");
  assert.deepEqual(requests, []);
  const audio = once(events, "audio");
  recognition.transcript("correction", "按新要求");
  recognition.speechStarted("correction");
  recognition.transcript("correction", "重复识别");
  await audio;

  assert.deepEqual(
    requests.map(({ path }) => path),
    ["/v1/chat/completions", "/v1/audio/speech"],
  );
  assert.deepEqual(requests[0].body.messages.slice(1), [{ role: "user", content: "按新要求" }]);
});

test("shows revisable captions during speech and replaces them with a final transcript", async (t) => {
  const modelInputs = [];
  const { events, session, recognition } = streamingFixture(async (url, options) => {
    const path = new URL(url).pathname;
    if (path === "/v1/chat/completions") {
      modelInputs.push(JSON.parse(options.body).messages.at(-1).content);
      return chatResponse("好的。");
    }
    if (path === "/v1/audio/speech") return audioResponse([1, 2]);
    throw new Error("Unexpected endpoint");
  });
  t.after(() => session.close());
  const captions = [];
  events.on("transcript", (caption) => {
    if (caption.speaker === "user") captions.push(caption);
  });

  recognition.ready();
  recognition.speechStarted("old");
  recognition.partial("old", "先查");
  recognition.speechStarted("current");
  recognition.partial("old", "旧字幕");
  recognition.partial("current", "等一下");
  recognition.partial("current", "等一下");
  recognition.partial("current", "等等，改成周五");
  assert.deepEqual(modelInputs, []);

  const audio = once(events, "audio");
  recognition.transcript("current", "等等，改成周五下午。");
  recognition.partial("current", "过时的临时字幕");
  await audio;
  assert.deepEqual(
    captions.map(({ text, replace, final }) => [text, replace, final ?? false]),
    [
      ["先查", true, false],
      ["", true, true],
      ["等一下", true, false],
      ["等等，改成周五", true, false],
      ["等等，改成周五下午。", true, true],
    ],
  );
  assert.deepEqual(modelInputs, ["等等，改成周五下午。"]);
});

test("synthesizes the opening clause while the reply is still streaming", async (t) => {
  const chat = new TransformStream();
  const writer = chat.writable.getWriter();
  const encoder = new TextEncoder();
  const speechInputs = [];
  const { events, session, recognition } = streamingFixture(async (url, options) => {
    const path = new URL(url).pathname;
    if (path === "/v1/chat/completions") return new Response(chat.readable);
    if (path === "/v1/audio/speech") {
      speechInputs.push(JSON.parse(options.body).input);
      return audioResponse([1, 2]);
    }
    throw new Error("Unexpected endpoint");
  });
  t.after(() => session.close());
  function writeToken(content) {
    const data = JSON.stringify({ choices: [{ delta: { content } }] });
    return writer.write(encoder.encode(`data: ${data}\n\n`));
  }

  recognition.ready();
  recognition.speechStarted("current");
  recognition.transcript("current", "怎么开始？");
  await writeToken("好，");
  await flush();
  assert.deepEqual(speechInputs, []);

  const firstAudio = once(events, "audio");
  await writeToken("我们可以先打开你的项目设置，");
  await flush();
  assert.deepEqual(speechInputs, ["好，我们可以先打开你的项目设置，"]);
  await firstAudio;

  const remainingAudio = once(events, "audio");
  await writeToken("找到语音选项，再选择实时识别。");
  await writer.close();
  await remainingAudio;
  assert.deepEqual(speechInputs, [
    "好，我们可以先打开你的项目设置，",
    "找到语音选项，再选择实时识别。",
  ]);
});

test("cancels streamed playback on a spoken interruption before the final transcript", async (t) => {
  const packets = [];
  let oldSpeech;
  const { events, session, recognition } = streamingFixture(async (url, options) => {
    const path = new URL(url).pathname;
    if (path === "/v1/chat/completions") return chatResponse("马上回答。");
    if (path !== "/v1/audio/speech") throw new Error("Unexpected endpoint");
    if (oldSpeech) return audioResponse([5, 6]);
    return new Response(
      new ReadableStream({
        start(controller) {
          oldSpeech = { controller, signal: options.signal };
          controller.enqueue(Uint8Array.of(1, 2));
        },
      }),
    );
  });
  t.after(() => session.close());
  events.on("audio", (packet) => packets.push(packet));
  recognition.ready();
  recognition.speechStarted("first");
  const firstAudio = once(events, "audio");
  recognition.transcript("first", "你好");
  await firstAudio;

  const interrupted = once(events, "interrupt");
  recognition.speechStarted("correction");
  assert.equal(oldSpeech.signal.aborted, false);
  recognition.partial("correction", "等等");
  assert.equal(oldSpeech.signal.aborted, true);
  await interrupted;
  oldSpeech.controller.enqueue(Uint8Array.of(3, 4));
  oldSpeech.controller.close();
  const nextAudio = once(events, "audio");
  recognition.transcript("correction", "等等");
  await nextAudio;
  await flush();
  assert.deepEqual(Buffer.concat(packets), Buffer.from([1, 2, 5, 6]));
});

test("keeps playing through a brief acknowledgement during streaming recognition", async (t) => {
  const speech = new TransformStream();
  const writer = speech.writable.getWriter();
  let modelRequests = 0;
  let playbackSignal;
  const { events, session, recognition } = streamingFixture(async (url, options) => {
    const path = new URL(url).pathname;
    if (path === "/v1/chat/completions") {
      modelRequests += 1;
      return chatResponse("我继续说。");
    }
    if (path === "/v1/audio/speech") {
      playbackSignal = options.signal;
      return new Response(speech.readable);
    }
    throw new Error("Unexpected endpoint");
  });
  t.after(() => session.close());

  recognition.ready();
  recognition.speechStarted("first");
  const firstAudio = once(events, "audio");
  recognition.transcript("first", "继续讲");
  await writer.write(Uint8Array.of(1, 2));
  await firstAudio;

  recognition.speechStarted("ack");
  recognition.partial("ack", "嗯");
  recognition.transcript("ack", "嗯，啊。");
  assert.equal(playbackSignal.aborted, false);
  assert.equal(modelRequests, 1);

  const nextAudio = once(events, "audio");
  await writer.write(Uint8Array.of(3, 4));
  await writer.close();
  assert.deepEqual(await nextAudio, [Buffer.from([3, 4])]);
});

test("holds a bot result until the user's streamed speech item finishes", async (t) => {
  const chatBodies = [];
  const { events, session, recognition } = streamingFixture(
    async (url, options) => {
      const path = new URL(url).pathname;
      if (path === "/v1/audio/speech") return audioResponse([1, 2]);
      if (path !== "/v1/chat/completions") throw new Error("Unexpected endpoint");
      const body = JSON.parse(options.body);
      chatBodies.push(body);
      if (body.messages.at(-1).role === "tool") return chatResponse("已经查到了。");
      const tool_calls = [
        { index: 0, id: "task-1", function: { name: "ask_bot", arguments: '{"text":"查日历"}' } },
      ];
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls } }] })}\n\ndata: [DONE]\n\n`,
      );
    },
    { botTasks: true },
  );
  t.after(() => session.close());
  recognition.ready();
  const task = once(events, "task");
  recognition.speechStarted("task");
  recognition.transcript("task", "查日历");
  await task;
  recognition.speechStarted("new-speech");
  assert.equal(session.deliverTaskResult({ id: "task-1", text: "有一个会议" }), true);
  assert.equal(chatBodies.length, 1);
  recognition.failed("task");
  assert.equal(chatBodies.length, 1);
  const audio = once(events, "audio");
  recognition.failed("new-speech");
  await audio;
  assert.deepEqual(chatBodies[1].messages.at(-1), {
    role: "tool",
    tool_call_id: "task-1",
    content: "有一个会议",
  });
});

test("an upstream recognition disconnect closes the session and ignores late audio", async () => {
  const { events, session, recognition, frames, isClosed } = streamingFixture(() => {
    throw new Error("Unexpected endpoint");
  });
  recognition.ready();
  const ended = once(events, "closed");
  recognition.speechStarted("speech");
  recognition.closed();
  await ended;
  recognition.transcript("speech", "已经关闭后的结果");
  session.pushAudio(speech);
  assert.equal(isClosed(), true);
  assert.deepEqual(frames, []);
});

test("delegates a streamed tool call and voices the actual result in the same conversation", {
  timeout: 2_000,
}, async (t) => {
  const chatBodies = [];
  const spoken = [];
  const { session, events } = sessionFixture(
    async (url, options) => {
      switch (new URL(url).pathname) {
        case "/v1/audio/transcriptions":
          return Response.json({ text: "查周四的日历" });
        case "/v1/chat/completions": {
          const body = JSON.parse(options.body);
          chatBodies.push(body);
          if (chatBodies.length > 1) return chatResponse("周四下午两点有会。");
          const deltas = [
            { index: 0, id: "task-7", function: { name: "ask_bot", arguments: '{"text":"查' } },
            { index: 0, function: { arguments: '周四的日历"}' } },
          ];
          return toolCallResponse(deltas);
        }
        case "/v1/audio/speech":
          spoken.push(JSON.parse(options.body).input);
          return audioResponse([1, 2]);
        default:
          throw new Error("Unexpected endpoint");
      }
    },
    {},
    { botTasks: true },
  );
  t.after(() => session.close());
  const task = once(events, "task");
  speak(session);
  assert.deepEqual(await task, [{ id: "task-7", text: "查周四的日历" }]);
  assert.equal(chatBodies[0].tools[0].function.name, "ask_bot");
  assert.deepEqual(spoken, []);
  const resultAudio = once(events, "audio");
  assert.equal(session.deliverTaskResult({ id: "wrong-id", text: "旧结果" }), false);
  assert.equal(session.deliverTaskResult({ id: "task-7", text: "周四14:00，例会" }), true);
  await resultAudio;
  assert.deepEqual(chatBodies[1].messages.at(-1), {
    role: "tool",
    tool_call_id: "task-7",
    content: "周四14:00，例会",
  });
  assert.deepEqual(spoken, ["周四下午两点有会。"]);
});

test("delegates all parallel tool calls as one bot request", async (t) => {
  const { events, session, recognition } = streamingFixture(
    async () =>
      toolCallResponse([
        {
          index: 1,
          id: "second",
          function: { name: "ask_bot", arguments: '{"text":"查明天的天气"}' },
        },
        {
          index: 0,
          id: "first",
          function: { name: "ask_bot", arguments: '{"text":"查今天的日历"}' },
        },
      ]),
    { botTasks: true },
  );
  t.after(() => session.close());
  const task = once(events, "task");
  recognition.ready();
  recognition.speechStarted("turn");
  recognition.transcript("turn", "帮我查今天的日历和明天的天气。");
  assert.deepEqual(await task, [{ id: "first", text: "查今天的日历\n查明天的天气" }]);
});

test("discards an oversized tool call and ignores more deltas for its index", async (t) => {
  const { events, session, recognition } = streamingFixture(
    async () =>
      toolCallResponse([
        { index: 0, id: "oversized", function: { name: "ask_bot", arguments: "a".repeat(8_001) } },
        {
          index: 0,
          id: "same-index",
          function: { name: "ask_bot", arguments: '{"text":"不应执行"}' },
        },
        {
          index: 1,
          id: "second",
          function: { name: "ask_bot", arguments: '{"text":"查今天的日历"}' },
        },
      ]),
    { botTasks: true },
  );
  t.after(() => session.close());
  const task = once(events, "task");
  recognition.ready();
  recognition.speechStarted("turn");
  recognition.transcript("turn", "帮我查今天的日历。");
  assert.deepEqual(await task, [{ id: "second", text: "查今天的日历" }]);
});

test("keeps all spoken phrases in one caption group", async (t) => {
  const { events, session, recognition } = streamingFixture(async (url) => {
    switch (new URL(url).pathname) {
      case "/v1/chat/completions":
        return chatResponse("第一句话。第二句话。");
      case "/v1/audio/speech":
        return audioResponse([1, 2]);
      default:
        throw new Error("Unexpected endpoint");
    }
  });
  t.after(() => session.close());
  const times = [];
  events.on("transcript", (caption) => {
    if (caption.speaker !== "assistant") return;
    times.push(caption.startMs);
    if (caption.final) events.emit("answered");
  });
  const answered = once(events, "answered");
  recognition.ready();
  recognition.speechStarted("turn");
  recognition.transcript("turn", "你好");
  await answered;
  assert.equal(times.length, 3);
  assert.ok(Number.isFinite(times[0]));
  assert.deepEqual(times, Array(3).fill(times[0]));
});

test("keeps pre-roll, streams Qwen text and emits only complete PCM samples", {
  timeout: 2_000,
}, async (t) => {
  const requests = [];
  const packets = [];
  const captions = [];
  const { events, session } = sessionFixture(async (url, options) => {
    requests.push({ url, options });
    switch (new URL(url).pathname) {
      case "/v1/audio/transcriptions":
        return Response.json({ text: "你好" });
      case "/v1/chat/completions":
        return chatResponse("欢迎！");
      case "/v1/audio/speech":
        return audioResponse([1], [2, 3, 4], [5], [6, 7]);
      default:
        throw new Error("Unexpected endpoint");
    }
  });
  t.after(() => session.close());
  events.on("audio", (packet) => packets.push(packet));
  events.on("transcript", (caption) => {
    captions.push(caption);
    if (caption.speaker === "assistant" && caption.final) events.emit("answered");
  });

  push(session, silence, 40);
  assert.equal(requests.length, 0);
  const answered = once(events, "answered");
  push(session, preRollSpeech, 4);
  speak(session);
  await answered;

  assert.deepEqual(
    requests.map(({ url }) => new URL(url).pathname),
    ["/v1/audio/transcriptions", "/v1/chat/completions", "/v1/audio/speech"],
  );
  assert(
    requests.every(
      ({ url, options }) =>
        new URL(url).origin === "https://api.siliconflow.cn" &&
        options.headers.Authorization === "Bearer fake-key" &&
        options.redirect === "error",
    ),
  );
  const clip = requests[0].options.body;
  assert.equal(clip.get("model"), "FunAudioLLM/SenseVoiceSmall");
  assert.equal(clip.get("file").type, "audio/wav");
  const wave = Buffer.from(await clip.get("file").arrayBuffer());
  assert.equal(wave.toString("ascii", 0, 4), "RIFF");
  assert.equal(wave.readUInt32LE(24), 16_000);
  assert(wave.subarray(44, 44 + 640 * 9).includes(preRollSpeech));
  const chat = JSON.parse(requests[1].options.body);
  assert.equal(
    chat.model,
    siliconflowLiveProvider.fields.find((field) => field.id === "model").default,
  );
  assert.equal(chat.enable_thinking, false);
  assert.equal(chat.stream, true);
  assert.equal(chat.messages.at(-1).content, "你好");
  const tts = JSON.parse(requests[2].options.body);
  assert.equal(tts.input, "欢迎！");
  assert.equal(tts.response_format, "pcm");
  assert.equal(tts.sample_rate, 24_000);
  assert.equal(tts.stream, true);
  assert(packets.every((packet) => packet.length % 2 === 0));
  assert.deepEqual(Buffer.concat(packets), Buffer.from([1, 2, 3, 4, 5, 6]));
  assert.deepEqual(captions[0], { speaker: "user", text: "你好", final: true });
});

test("sustained speech interrupts playback and stale audio never reaches the next turn", {
  timeout: 2_000,
}, async (t) => {
  const oldSpeech = Promise.withResolvers();
  const sentAudio = [];
  const chatBodies = [];
  let transcriptions = 0;
  let speeches = 0;
  let interrupts = 0;
  const { events, session } = sessionFixture(
    async (url, options) => {
      switch (new URL(url).pathname) {
        case "/v1/audio/transcriptions":
          transcriptions += 1;
          return Response.json({ text: transcriptions === 1 ? "说慢一点" : "我改主意了" });
        case "/v1/chat/completions":
          chatBodies.push(JSON.parse(options.body));
          return chatResponse(chatBodies.length === 1 ? "第一条。" : "按新的要求。");
        case "/v1/audio/speech":
          speeches += 1;
          if (speeches !== 1) return audioResponse([5, 6]);
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(Uint8Array.of(1, 2));
                oldSpeech.resolve({ controller, signal: options.signal });
              },
            }),
          );
        default:
          throw new Error("Unexpected endpoint");
      }
    },
    { model: "Qwen/Qwen3.8-27B" },
  );
  t.after(() => session.close());
  events.on("audio", (packet) => sentAudio.push(packet));
  events.on("interrupt", () => interrupts++);
  events.on("transcript", (caption) => {
    if (caption.speaker === "assistant" && caption.final) events.emit("answered");
  });

  const firstAudio = once(events, "audio");
  speak(session);
  await firstAudio;
  const old = await oldSpeech.promise;
  push(session, speech, 4);
  session.pushAudio(silence);
  assert.equal(interrupts, 0);
  push(session, speech, 5);
  assert.equal(interrupts, 1);
  assert.equal(old.signal.aborted, true);
  old.controller.enqueue(Uint8Array.of(0xca, 0xfe));
  old.controller.close();
  const answered = once(events, "answered");
  push(session, silence, 24);
  await answered;
  await setImmediate();

  assert.deepEqual(Buffer.concat(sentAudio), Buffer.from([1, 2, 5, 6]));
  assert.equal(chatBodies[1].model, "Qwen/Qwen3.8-27B");
  assert.deepEqual(chatBodies[1].messages.slice(1), [
    { role: "user", content: "说慢一点" },
    { role: "assistant", content: "第一条。" },
    { role: "user", content: "我改主意了" },
  ]);
});
test("rejects a whole overlong utterance and transcribes the next complete turn", async (t) => {
  const requests = [];
  const { events, session } = sessionFixture(
    async (url) => {
      const path = new URL(url).pathname;
      requests.push(path);
      if (path.endsWith("/speech")) return audioResponse([1, 2]);
      return Response.json({ text: "" });
    },
    {},
    { botTasks: true },
  );
  t.after(() => session.close());
  push(session, speech, 1000);
  push(session, Buffer.alloc(640, 45), 50);
  assert.deepEqual(requests, []);
  const notice = once(events, "transcript");
  push(session, silence, 24);
  const [caption] = await notice;
  assert.equal(caption.speaker, "assistant");
  assert.ok(caption.text);
  assert.deepEqual(requests, ["/v1/audio/speech"]);
  push(session, silence, 12);
  push(session, speech, 1000);
  push(session, silence, 24);
  assert.deepEqual(requests, ["/v1/audio/speech", "/v1/audio/transcriptions"]);
});
