import { Playback } from "./playback.js";

const voiceEndpoint = location.protocol === "https:" ? "/live-voice" : "/api/live-voice";

const captionGapMs = 950;
const uploadLimitBytes = 6400;
const silence = new ArrayBuffer(640);

class VoiceCall {
  closed = false;
  ready = false;
  muted = false;

  constructor(connection, view) {
    this.connection = connection;
    this.view = view;
  }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("请在本机或 HTTPS 页面打开通话，浏览器才能访问麦克风。");
    }

    this.context = new AudioContext();
    this.playback = new Playback(this.context, this.view.setSpeaking, this.view.playbackOverloaded);
    await this.context.resume();
    if (this.closed) return;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: { ideal: 1 },
        echoCancellation: true,
        noiseSuppression: true,
      },
    });
    if (this.closed) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    this.stream = stream;
    for (const track of stream.getAudioTracks()) {
      track.onended = () => this.view.end("麦克风已断开。");
    }

    await this.context.audioWorklet.addModule(new URL("./capture.js", import.meta.url));
    if (this.closed) return;

    this.microphone = this.context.createMediaStreamSource(stream);
    this.capture = new AudioWorkletNode(this.context, "pcm16-capture", { channelCount: 1 });
    this.capture.port.onmessage = ({ data }) => {
      if (
        this.ready &&
        this.socket.readyState === WebSocket.OPEN &&
        this.socket.bufferedAmount < uploadLimitBytes
      ) {
        this.socket.send(this.muted ? silence : data);
      }
    };
    this.microphone.connect(this.capture).connect(this.context.destination);
    this.connect();
  }

  connect() {
    this.view.connecting();
    const url = new URL(`${voiceEndpoint}/socket`, location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    this.socket = new WebSocket(url);
    this.socket.binaryType = "arraybuffer";
    this.socket.onopen = () => {
      this.socket.send(JSON.stringify({ type: "start", ...this.connection }));
      this.connection = undefined;
    };
    this.socket.onmessage = ({ data }) => this.receive(data);
    this.socket.onclose = () =>
      this.view.end(this.ready ? "语音连接已断开。" : "语音连接未能建立。");
    this.socket.onerror = () => this.view.end("无法连接语音服务，请检查本地预览服务是否已启动。");
    this.timer = setTimeout(() => this.view.end("连接超时，请检查网络和语音配置。"), 20000);
  }

  receive(data) {
    if (this.closed) return;
    if (typeof data !== "string") {
      if (this.ready) this.playback.play(data);
      return;
    }

    const event = JSON.parse(data);
    switch (event.type) {
      case "ready":
        clearTimeout(this.timer);
        this.ready = true;
        this.view.ready();
        break;
      case "interrupt":
        this.playback.clear();
        this.view.interrupted();
        break;
      case "audio-overload":
        this.view.playbackOverloaded();
        break;
      case "transcript":
        this.view.transcript(event);
        break;
      case "task":
        this.view.task(event);
        break;
      case "error":
        this.view.end(event.message || "语音服务出了问题。");
        break;
    }
  }

  setMuted(muted) {
    this.muted = muted;
    for (const track of this.stream.getAudioTracks()) track.enabled = !muted;
  }

  close() {
    this.closed = true;
    this.ready = false;
    this.connection = undefined;
    clearTimeout(this.timer);
    this.playback?.clear();
    for (const track of this.stream?.getTracks() ?? []) {
      track.onended = null;
      track.stop();
    }
    if (this.capture) {
      this.capture.port.close();
      this.capture.disconnect();
    }
    this.microphone?.disconnect();
    if (this.context && this.context.state !== "closed") void this.context.close().catch(() => {});
    if (this.socket) {
      this.socket.onopen = null;
      this.socket.onmessage = null;
      this.socket.onclose = null;
      this.socket.onerror = null;
      this.socket.close();
    }
  }
}

const form = document.querySelector("#connection");
const providerPicker = document.querySelector("#provider");
const providerFields = document.querySelector("#provider-fields");
const providerMode = document.querySelector("#provider-mode");
const consent = document.querySelector("#consent");
const startCall = form.querySelector('button[type="submit"]');
const controls = document.querySelector("#controls");
const mute = document.querySelector("#mute");
const hangup = document.querySelector("#hangup");
const status = document.querySelector("#status");
const taskStatus = document.querySelector("#task-status");
const playbackNotice = document.querySelector("#playback-notice");
const error = document.querySelector("#error");
const transcript = document.querySelector("#transcript");
const lines = document.querySelector("#lines");
const pending = new Map();
const providers = new Map();
const taskMessages = new Map([
  ["working", "正在处理任务…"],
  ["done", "任务结果已返回。"],
  ["error", "这次任务未能完成。"],
]);
const search = new URLSearchParams(location.search);
const botId = search.get("botId");
const spaceId = search.get("spaceId");
const target = botId && spaceId ? { botId, spaceId } : {};
const taskDisclosure = target.botId ? "和任务结果" : "";
const defaultConsent = `通话音频${taskDisclosure}会发送至所选的语音供应商。`;
consent.textContent = defaultConsent;
let active;

function updateProviderFields(provider) {
  const matches = ({ field, equals }) => form.elements.namedItem(field)?.value === equals;
  for (const { id, visibleWhen } of provider.fields) {
    if (!visibleWhen) continue;
    const control = form.elements.namedItem(id);
    const visible = matches(visibleWhen);
    control.disabled = !visible;
    control.closest(".field").hidden = !visible;
  }

  const recipients = (provider.audioRecipients ?? [])
    .filter(({ when }) => matches(when))
    .map(({ label }) => label);
  consent.textContent = recipients.length
    ? `通话音频会发送至${recipients.join("、")}。转写文本${taskDisclosure}会发送至所选的语音供应商。`
    : defaultConsent;
}

function renderProviderFields() {
  const provider = providers.get(providerPicker.value);
  providerMode.hidden = provider?.mode !== "native";
  providerMode.textContent = providerMode.hidden ? "" : "实时生成语音，播报时仍可收音。";
  providerFields.replaceChildren();
  if (!provider) return;

  for (const field of provider.fields) {
    const label = document.createElement("label");
    label.className = "field";
    let control;
    if (field.type === "select") {
      control = document.createElement("select");
      for (const option of field.options ?? []) {
        control.add(new Option(option.label, option.value));
      }
    } else {
      control = document.createElement("input");
      control.type = field.type;
      control.autocomplete = field.type === "password" ? "new-password" : "off";
      control.spellcheck = false;
    }
    control.name = field.id;
    control.required = field.required;
    if (field.type !== "password" && typeof field.default === "string") {
      control.value = field.default;
    }
    label.append(field.label, control);
    providerFields.append(label);
  }
  updateProviderFields(provider);
}

async function loadProviders() {
  try {
    const response = await fetch(`${voiceEndpoint}/providers`, { cache: "no-store" });
    if (!response.ok) throw new Error();
    const catalog = await response.json();
    if (catalog.providers.length === 0) throw new Error();
    providerPicker.replaceChildren();
    for (const provider of catalog.providers) {
      providers.set(provider.id, provider);
      providerPicker.add(new Option(provider.label, provider.id));
    }
    renderProviderFields();
    providerPicker.disabled = false;
    startCall.disabled = false;
  } catch {
    providerPicker.replaceChildren(new Option("配置未加载", ""));
    error.textContent = "无法加载语音供应商。请确认本地预览服务已启动，再刷新页面。";
    error.hidden = false;
  }
}

function updateTranscript({ speaker, text, final, startMs, endMs, replace = false }) {
  if ((speaker !== "user" && speaker !== "assistant") || typeof text !== "string") return;
  const start = Number.isFinite(startMs) ? startMs : performance.now();
  const end = Number.isFinite(endMs) ? endMs : start;
  let line = pending.get(speaker);
  if (line && (line.replace !== replace || (!replace && start - line.end > captionGapMs))) {
    line = undefined;
  }
  if (!line && text.trim()) {
    const row = document.createElement("li");
    const label = document.createElement("span");
    label.className = "speaker";
    label.textContent = speaker === "user" ? "你" : "助手";
    line = { row, textNode: document.createElement("span"), end, replace };
    row.append(label, line.textNode);
    lines.append(row);
    pending.set(speaker, line);
  }
  if (replace && !text.trim()) {
    line?.row.remove();
    if (line) pending.delete(speaker);
  } else if (line && text) {
    if (replace) line.textNode.textContent = text;
    else line.textNode.append(text);
    line.end = Math.max(line.end, end);
  }
  if (final && (!replace || line)) pending.delete(speaker);
  while (lines.childElementCount > 24) lines.firstElementChild.remove();
  transcript.hidden = lines.childElementCount === 0;
  lines.scrollTop = lines.scrollHeight;
}

function finishCall(call, message) {
  if (active !== call) return;
  active = undefined;
  call.close();
  form.hidden = false;
  controls.hidden = true;
  taskStatus.hidden = true;
  playbackNotice.hidden = true;
  status.textContent = message ? "通话已断开" : "通话已结束";
  error.hidden = !message;
  error.textContent = message ?? "";
  startCall.focus();
}

function updateTaskStatus({ status, message }) {
  if (!target.botId) return;
  const fallback = taskMessages.get(status);
  if (!fallback) return;
  taskStatus.textContent = (typeof message === "string" && message.trim()) || fallback;
  taskStatus.hidden = false;
}

function clearTranscript() {
  lines.replaceChildren();
  transcript.hidden = true;
  pending.clear();
}

providerPicker.addEventListener("change", () => {
  renderProviderFields();
  status.textContent = "";
  error.hidden = true;
  clearTranscript();
});

providerFields.addEventListener("change", () => {
  const provider = providers.get(providerPicker.value);
  if (provider) updateProviderFields(provider);
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const provider = providers.get(providerPicker.value);
  if (active || !provider) return;

  const values = new FormData(form);
  const config = Object.fromEntries(
    provider.fields
      .filter(({ id }) => values.has(id))
      .map(({ id }) => [id, String(values.get(id)).trim()]),
  );
  for (const password of providerFields.querySelectorAll('input[type="password"]')) {
    password.value = "";
  }

  error.hidden = true;
  taskStatus.hidden = true;
  playbackNotice.hidden = true;
  form.hidden = true;
  controls.hidden = false;
  mute.disabled = true;
  mute.textContent = "静音";
  mute.setAttribute("aria-pressed", "false");
  status.textContent = "正在请求麦克风…";
  clearTranscript();

  let speaking = false;
  const showAudioState = () => {
    if (active !== call || !call.ready) return;
    if (call.muted) status.textContent = "麦克风已静音";
    else status.textContent = speaking ? `正在播报 · ${provider.label}` : "正在听";
  };
  const call = new VoiceCall(
    { provider: provider.id, config, ...target },
    {
      connecting: () => {
        status.textContent = `正在连接 ${provider.label}…`;
      },
      ready: () => {
        mute.disabled = false;
        showAudioState();
      },
      setSpeaking: (value) => {
        if (speaking === value) return;
        speaking = value;
        showAudioState();
      },
      playbackOverloaded: () => {
        playbackNotice.hidden = false;
      },
      interrupted: () => {
        pending.delete("assistant");
        showAudioState();
      },
      transcript: updateTranscript,
      task: updateTaskStatus,
      end: (message) => finishCall(call, message),
    },
  );
  active = call;
  hangup.focus();
  void call.start().catch((failure) => {
    const message =
      failure.name === "NotAllowedError" ? "请允许浏览器访问麦克风。" : failure.message;
    finishCall(call, message || "无法启动麦克风。");
  });
});

mute.addEventListener("click", () => {
  if (!active?.ready) return;
  active.setMuted(!active.muted);
  mute.setAttribute("aria-pressed", String(active.muted));
  mute.textContent = active.muted ? "取消静音" : "静音";
  active.view.ready();
});

hangup.addEventListener("click", () => {
  if (active) finishCall(active);
});

window.addEventListener("pagehide", () => {
  if (active) finishCall(active);
});

void loadProviders();
