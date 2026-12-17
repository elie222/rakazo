// @vitest-environment jsdom

import { deferred } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const voice = vi.hoisted(() => ({
  catalog: vi.fn(),
  discover: vi.fn().mockResolvedValue({ models: [], voices: [] }),
  credentials: vi.fn(),
  status: vi.fn(),
  voices: vi.fn(),
  models: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  setVoice: vi.fn(),
  setSpeechModel: vi.fn(),
}));

const models = vi.hoisted(() => ({
  beginOAuth: vi.fn(),
  completeOAuth: vi.fn(),
  finishOAuth: vi.fn(),
  cancelOAuth: vi.fn(),
  submitOAuthCode: vi.fn(),
  // Read keys for the Models data a sign-in here makes stale.
  credentials: vi.fn(),
  list: vi.fn(),
}));

const { speak, activeCall } = vi.hoisted(() => ({
  speak: vi.fn(async () => undefined),
  activeCall: { current: null as { phase: string } | null },
}));
vi.mock("../../lib/calls/tts.js", () => ({ speaker: { speak, state: {} } }));
vi.mock("../../lib/calls/call-session", () => ({ useCallSession: () => activeCall.current }));
vi.mock("../../lib/query/rpc", () => ({
  rpc: { voice, models },
  rpcForSpace: () => ({ voice, models }),
  createSpaceRpc: () => ({ voice, models }),
  selectedSpaceId: () => null,
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const { Disclosure, FormActions, Label, OptionSelect, Switch, useCopyText } =
    await importOriginal<typeof UiWeb>();
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    toast,
    Spinner: (props: ComponentProps<"svg">) => <svg role="status" {...props} />,
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
    Dialog: Container,
    DialogClose: Container,
    DialogContent: Container,
    DialogTitle: Container,
    Disclosure,
    FormActions,
    Field: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    FieldLabel: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
      <label htmlFor={htmlFor}>{children}</label>
    ),
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    OptionSelect,
    Switch,
    Label,
    useCopyText,
  };
});

import { spaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { VoiceSettingsOverlay } from "./VoiceSettingsOverlay";

function withQueries(ui: ReactNode, client = new QueryClient()) {
  client.setDefaultOptions({ queries: { retry: false } });
  return <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
}

const fish = {
  id: "cred-fish",
  provider: "fish-audio",
  hasKey: true,
  isDefault: true,
  voiceId: "voice-1",
  speechModel: "",
  transcribe: true,
};
const eleven = {
  id: "cred-eleven",
  provider: "elevenlabs",
  hasKey: true,
  isDefault: false,
  voiceId: "rachel",
  speechModel: "",
  transcribe: true,
};

function selects(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>('[role="combobox"]')];
}

async function choose(trigger: HTMLElement | undefined, label: string) {
  if (!trigger) throw new Error("Missing select");
  await act(async () => trigger.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) =>
    entry.textContent?.startsWith(label),
  );
  if (!option) throw new Error(`Missing option ${label}`);
  await act(async () => option.click());
}

function speechModelInput(container: HTMLElement): HTMLInputElement | undefined {
  return [...container.querySelectorAll("input")].find((input) => {
    const label = container.querySelector(`label[for="${input.id}"]`);
    return label?.textContent === "Speech model";
  });
}

it("selects an available provider when the saved self-hosted provider is hidden", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.catalog.mockResolvedValue([
    { id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true },
  ]);
  voice.credentials
    .mockResolvedValueOnce([{ ...fish, provider: "openai-compatible" }])
    .mockResolvedValue([]);
  voice.disconnect.mockClear().mockResolvedValue(undefined);
  voice.status.mockResolvedValue({ ready: true, provider: "openai-compatible" });
  voice.voices.mockClear();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    expect(container.textContent).toContain("ElevenLabs");
    expect(container.textContent).not.toContain("Server URL");
    expect(container.querySelector('input[placeholder="Paste your API key"]')).not.toBeNull();
    expect(voice.voices).not.toHaveBeenCalled();
    const disconnect = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Disconnect Self-hosted",
    );
    expect(disconnect).toBeTruthy();
    await act(async () => disconnect!.click());
    expect(voice.disconnect).toHaveBeenCalledWith({ provider: "openai-compatible" });
    expect(container.textContent).not.toContain("Self-hosted");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("saves a speech model on the existing pane of a provider that takes one", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.catalog.mockResolvedValue([
    { id: "fish-audio", name: "Fish Audio", description: "", transcribe: true, speechModel: true },
    { id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true, speechModel: true },
    { id: "openai", name: "OpenAI", description: "", transcribe: true },
  ]);
  voice.credentials.mockResolvedValue([fish, eleven]);
  voice.status.mockResolvedValue({
    configured: true,
    ready: true,
    transcribe: true,
    provider: "fish-audio",
    voiceId: "voice-1",
  });
  voice.voices.mockImplementation(async ({ provider }: { provider?: string }) =>
    provider === "elevenlabs"
      ? [{ id: "rachel", label: "Rachel" }]
      : [{ id: "voice-1", label: "Aria" }],
  );
  voice.setSpeechModel.mockImplementation(async ({ speechModel }: { speechModel: string }) => ({
    ...eleven,
    speechModel,
  }));

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const input = speechModelInput(container);
    expect(input).toBeTruthy();
    expect(input?.placeholder).toBe("Optional");

    await choose(selects(container)[0], "OpenAI");
    await act(async () => {
      await Promise.resolve();
    });
    expect(speechModelInput(container)).toBeUndefined();

    await choose(selects(container)[0], "ElevenLabs");
    await act(async () => {
      await Promise.resolve();
    });
    const elevenInput = speechModelInput(container);
    if (!elevenInput) throw new Error("Missing speech model field");
    await act(async () => {
      elevenInput.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(elevenInput, "eleven_v4");
      elevenInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      elevenInput.blur();
    });

    expect(voice.setSpeechModel).toHaveBeenCalledWith({
      scope: "account",
      provider: "elevenlabs",
      speechModel: "eleven_v4",
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

function labelledInput(container: HTMLElement, text: string): HTMLInputElement {
  const found = [...container.querySelectorAll("input")].find(
    (input) => container.querySelector(`label[for="${input.id}"]`)?.textContent === text,
  );
  if (!found) throw new Error(`Missing field: ${text}`);
  return found;
}

it("connects a self-hosted speech server by URL without a key", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.connect.mockReset();
  voice.catalog.mockResolvedValue([
    {
      id: "openai-compatible",
      name: "Self-hosted",
      description: "",
      transcribe: true,
      freeformVoice: true,
    },
  ]);
  voice.credentials.mockResolvedValue([]);
  voice.status.mockResolvedValue({
    configured: false,
    ready: false,
    transcribe: false,
    provider: null,
    voiceId: "",
  });
  voice.connect.mockResolvedValue({
    id: "cred-local",
    provider: "openai-compatible",
    hasKey: true,
    isDefault: true,
    voiceId: "af_heart",
    speechModel: "",
    transcribe: true,
    endpoint: "http://100.64.0.10:8810/v1",
  });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const connect = () =>
    [...container.querySelectorAll("button")].find((entry) => entry.textContent === "Connect");
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(labelledInput(container, "API key").placeholder).toBe("Optional");
    expect(labelledInput(container, "Speech model").placeholder).toBe(
      "mlx-community/Kokoro-82M-bf16",
    );
    expect(connect()?.disabled).toBe(true);

    await type(labelledInput(container, "Server URL"), " http://100.64.0.10:8810 ");
    expect(connect()?.disabled).toBe(false);
    const sttServer = labelledInput(container, "Transcription server URL");
    expect(sttServer.placeholder).toBe("http://100.64.0.10:8810");
    const sttKeyField = () =>
      [...container.querySelectorAll("label")].find(
        (label) => label.textContent === "Transcription API key",
      );
    expect(sttKeyField()).toBeUndefined();
    await type(sttServer, " http://100.64.0.11:9000 ");
    await type(labelledInput(container, "Transcription API key"), " stt-test-key ");
    await act(async () => {
      connect()?.click();
    });

    expect(voice.connect).toHaveBeenCalledWith({
      scope: "account",
      provider: "openai-compatible",
      apiKey: "",
      voiceId: undefined,
      baseUrl: "http://100.64.0.10:8810",
      ttsModel: undefined,
      sttModel: undefined,
      sttBaseUrl: "http://100.64.0.11:9000",
      sttApiKey: "stt-test-key",
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it.each([
  { field: "Server URL", value: "http://100.64.0.11:8880/v1" },
  { field: "Transcription server URL", value: "http://100.64.0.12:9000" },
  { field: "Speech model", value: "new-model" },
  { field: "Transcription model", value: "new-transcriber" },
  { field: "Transcription vocabulary", value: "Acme, Xyla" },
  { field: "Transcription vocabulary", value: "" },
  { field: "API key", value: "replacement-test-key" },
])(
  "restores saved self-hosted fields and reconnects after editing $field",
  async ({ field, value }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    voice.connect.mockReset();
    const saved = {
      ...fish,
      provider: "openai-compatible",
      endpoint: "http://100.64.0.10:8810/v1",
      ttsModel: "saved-speech",
      sttModel: "saved-transcription",
      transcriptionVocabulary: "Saved term",
    };
    voice.catalog.mockResolvedValue([
      {
        id: saved.provider,
        name: "Self-hosted",
        description: "",
        transcribe: true,
        transcriptionVocabulary: true,
      },
    ]);
    voice.credentials.mockResolvedValue([saved]);
    voice.status.mockResolvedValue({
      configured: true,
      ready: true,
      provider: saved.provider,
      voiceId: saved.voiceId,
    });
    voice.voices.mockResolvedValue([{ id: saved.voiceId, label: "Saved voice" }]);
    voice.connect.mockResolvedValue(saved);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
        );
      });
      expect(labelledInput(container, "Server URL").value).toBe(saved.endpoint);
      expect(labelledInput(container, "Speech model").value).toBe(saved.ttsModel);
      expect(labelledInput(container, "Transcription model").value).toBe(saved.sttModel);
      expect(labelledInput(container, "Transcription vocabulary").value).toBe(
        saved.transcriptionVocabulary,
      );
      expect(labelledInput(container, "API key").value).toBe("");
      await act(async () => {
        const input = labelledInput(container, field);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      if (field === "Server URL" || field === "Transcription server URL") {
        expect(labelledInput(container, "Transcription vocabulary").value).toBe("");
      }
      await act(async () => {
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "Reconnect")
          ?.click();
      });
      expect(voice.connect).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: saved.provider,
          // The API decides whether a new server or model invalidates this voice.
          voiceId: saved.voiceId,
          baseUrl: field === "Server URL" ? value : saved.endpoint,
          ttsModel: field === "Speech model" ? value : saved.ttsModel,
          sttModel: field === "Transcription model" ? value : saved.sttModel,
        }),
      );
      const sent = voice.connect.mock.calls[0]?.[0];
      if (field === "Transcription vocabulary") {
        expect(sent).toHaveProperty("transcriptionVocabulary", value);
      } else {
        expect(sent).not.toHaveProperty("transcriptionVocabulary");
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);

it("keeps self-hosted edits typed while a reconnect is in flight", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const saved = {
    ...fish,
    provider: "openai-compatible",
    voiceId: "",
    endpoint: "http://127.0.0.1:8000/v1",
    ttsModel: "saved-speech",
    sttModel: "saved-transcription",
  };
  voice.catalog.mockReset().mockResolvedValue([
    {
      id: "openai-compatible",
      name: "Self-hosted",
      description: "",
      transcribe: true,
      freeformVoice: true,
    },
  ]);
  voice.credentials.mockReset().mockResolvedValue([saved]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "openai-compatible" });
  voice.voices.mockReset().mockResolvedValue([]);
  let releaseConnect: () => void = () => undefined;
  voice.connect
    .mockReset()
    .mockImplementationOnce(
      () => new Promise((resolve) => (releaseConnect = () => resolve(saved))),
    );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    await vi.waitFor(() =>
      expect(labelledInput(container, "Server URL").value).toBe(saved.endpoint),
    );
    const reconnect = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Reconnect",
    );
    if (!reconnect) throw new Error("Missing reconnect button");
    await act(async () => {
      reconnect.click();
    });
    // Typed while the connect is in flight; the request carries the values from the click.
    await type(labelledInput(container, "Server URL"), "http://127.0.0.1:7000/v1");
    await type(labelledInput(container, "Speech model"), "typed-speech");
    await type(labelledInput(container, "API key"), "replacement-typed-key");
    await act(async () => {
      releaseConnect();
    });

    expect(voice.connect).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: saved.endpoint, ttsModel: saved.ttsModel, apiKey: "" }),
    );
    // The refresh that lands with the answer keeps what was typed after it started.
    await vi.waitFor(() => expect(voice.credentials).toHaveBeenCalledTimes(2));
    expect(labelledInput(container, "Server URL").value).toBe("http://127.0.0.1:7000/v1");
    expect(labelledInput(container, "Speech model").value).toBe("typed-speech");
    expect(labelledInput(container, "API key").value).toBe("replacement-typed-key");
    expect(labelledInput(container, "Transcription model").value).toBe("saved-transcription");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows what a reconnect saved for fields edited before it started", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const saved = {
    ...fish,
    provider: "openai-compatible",
    voiceId: "",
    endpoint: "http://127.0.0.1:8000/v1",
    ttsModel: "saved-speech",
    sttModel: "saved-transcription",
  };
  voice.catalog.mockReset().mockResolvedValue([
    {
      id: "openai-compatible",
      name: "Self-hosted",
      description: "",
      transcribe: true,
      freeformVoice: true,
    },
  ]);
  // The server adds the missing /v1 and keeps the speech model the blank field left out.
  voice.credentials
    .mockReset()
    .mockResolvedValueOnce([saved])
    .mockResolvedValue([{ ...saved, endpoint: "http://127.0.0.1:7000/v1" }]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "openai-compatible" });
  voice.voices.mockReset().mockResolvedValue([]);
  let releaseConnect: () => void = () => undefined;
  voice.connect
    .mockReset()
    .mockImplementationOnce(
      () => new Promise((resolve) => (releaseConnect = () => resolve(saved))),
    );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    await vi.waitFor(() =>
      expect(labelledInput(container, "Server URL").value).toBe(saved.endpoint),
    );
    await type(labelledInput(container, "Server URL"), "http://127.0.0.1:7000");
    await type(labelledInput(container, "Speech model"), "");
    const reconnect = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Reconnect",
    );
    if (!reconnect) throw new Error("Missing reconnect button");
    await act(async () => {
      reconnect.click();
    });
    await type(labelledInput(container, "Transcription model"), "typed-transcription");
    await act(async () => {
      releaseConnect();
    });

    expect(voice.connect).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "http://127.0.0.1:7000", ttsModel: undefined }),
    );
    await vi.waitFor(() => expect(voice.credentials).toHaveBeenCalledTimes(2));
    expect(labelledInput(container, "Server URL").value).toBe("http://127.0.0.1:7000/v1");
    expect(labelledInput(container, "Speech model").value).toBe("saved-speech");
    expect(labelledInput(container, "Transcription model").value).toBe("typed-transcription");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("follows the voice a reconnect saves when the voice field was edited and reverted", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const saved = {
    ...fish,
    provider: "openai-compatible",
    voiceId: "af_heart",
    endpoint: "http://127.0.0.1:8000/v1",
    ttsModel: "saved-speech",
    sttModel: "saved-transcription",
  };
  voice.catalog.mockReset().mockResolvedValue([
    {
      id: "openai-compatible",
      name: "Self-hosted",
      description: "",
      transcribe: true,
      freeformVoice: true,
    },
  ]);
  // The connect on a new endpoint drops the old voice; the server picks another.
  voice.credentials
    .mockReset()
    .mockResolvedValueOnce([saved])
    .mockResolvedValue([{ ...saved, voiceId: "voice_new", endpoint: "http://127.0.0.1:7000/v1" }]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "openai-compatible" });
  voice.voices.mockReset().mockResolvedValue([{ id: "voice_new", label: "November" }]);
  voice.connect.mockReset().mockResolvedValue(saved);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    await vi.waitFor(() => expect(labelledInput(container, "Voice").value).toBe("af_heart"));
    // Edit the voice and put the saved one back; the field still counts as edited.
    await type(labelledInput(container, "Voice"), "am_custom");
    await type(labelledInput(container, "Voice"), "af_heart");
    const reconnect = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Reconnect",
    );
    if (!reconnect) throw new Error("Missing reconnect button");
    await act(async () => {
      reconnect.click();
    });

    await vi.waitFor(() => expect(voice.credentials).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(labelledInput(container, "Voice").value).toBe("voice_new"));
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it.each([null, "space-edited"])("plays a sample for the bound space %s", async (spaceId) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  speak.mockClear();
  voice.catalog.mockResolvedValue([
    { id: "fish-audio", name: "Fish Audio", description: "", transcribe: true },
  ]);
  voice.credentials.mockResolvedValue([fish]);
  voice.status.mockResolvedValue({ ready: true, provider: fish.provider });
  voice.voices.mockResolvedValue([{ id: fish.voiceId, label: "Aria" }]);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      const panel = <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />;
      root.render(
        withQueries(
          spaceId ? <SpaceRpcProvider spaceId={spaceId}>{panel}</SpaceRpcProvider> : panel,
        ),
      );
    });
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.getAttribute("aria-label") === "Hear a sample")
        ?.click();
    });
    await vi.waitFor(() =>
      expect(speak).toHaveBeenCalledWith(
        "Hi, this is how I'll sound when I read replies out loud.",
        { spaceId, scope: "account" },
      ),
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("does not play a sample during a call", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  speak.mockClear();
  activeCall.current = { phase: "speaking" };
  voice.catalog.mockResolvedValue([
    { id: "fish-audio", name: "Fish Audio", description: "", transcribe: true },
  ]);
  voice.credentials.mockResolvedValue([fish]);
  voice.status.mockResolvedValue({ ready: true, provider: fish.provider });
  voice.voices.mockResolvedValue([{ id: fish.voiceId, label: "Aria" }]);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    const sample = [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Hear a sample",
    );
    if (!sample) throw new Error("Missing sample button");
    expect(sample.disabled).toBe(true);
    await act(async () => sample.click());
    expect(speak).not.toHaveBeenCalled();
  } finally {
    activeCall.current = null;
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows the new saved voice when preferences change while the pane is open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.catalog.mockResolvedValue([
    { id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true },
  ]);
  voice.credentials.mockResolvedValue([eleven]);
  voice.status.mockResolvedValue({ ready: true, provider: "elevenlabs" });
  voice.voices.mockResolvedValue([
    { id: "rachel", label: "Rachel" },
    { id: "sam", label: "Sam" },
  ]);
  const client = new QueryClient();
  const credentialsRead = spaceQueries(null, null).voice.credentials.queryOptions({
    input: { scope: "account" },
  });
  const otherReader = new QueryObserver(client, { ...credentialsRead, staleTime: Infinity });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(
          <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />,
          client,
        ),
      );
    });
    expect(container.textContent).toContain("Rachel");
    const unsubscribe = otherReader.subscribe(() => undefined);
    voice.credentials.mockResolvedValue([{ ...eleven, voiceId: "sam" }]);
    await act(async () => spaceChanged("preferences", client));
    unsubscribe();
    expect(container.textContent).toContain("Sam");
  } finally {
    otherReader.destroy();
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("removes old choices if a preference change cannot load its voice list", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.catalog.mockResolvedValue([
    { id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true },
  ]);
  voice.credentials.mockResolvedValue([eleven]);
  voice.status.mockResolvedValue({ ready: true, provider: "elevenlabs" });
  voice.voices.mockResolvedValue([{ id: "rachel", label: "Old voice label" }]);
  const client = new QueryClient();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(
          <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />,
          client,
        ),
      );
    });
    expect(container.textContent).toContain("Old voice label");
    voice.voices.mockRejectedValue(new Error("Voice list unavailable"));
    await act(async () => spaceChanged("preferences", client));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Voice list unavailable");
    expect(container.textContent).not.toContain("Old voice label");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("reloads speech model choices on a preference change", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.catalog.mockResolvedValue([
    {
      id: "elevenlabs",
      name: "ElevenLabs",
      transcribe: true,
      speechModel: true,
      speechModels: true,
    },
  ]);
  voice.credentials.mockResolvedValue([{ ...eleven, speechModel: "first" }]);
  voice.status.mockResolvedValue({ ready: true, provider: "elevenlabs" });
  voice.voices.mockResolvedValue([]);
  voice.models.mockReset().mockResolvedValueOnce([{ id: "first", label: "First model" }]);
  const client = new QueryClient();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(
          <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />,
          client,
        ),
      );
    });
    expect(container.textContent).toContain("First model");
    voice.credentials.mockResolvedValue([{ ...eleven, speechModel: "second" }]);
    voice.models.mockResolvedValue([{ id: "second", label: "Second model" }]);
    await act(async () => spaceChanged("preferences", client));
    expect(voice.models).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Second model");
    expect(container.textContent).not.toContain("First model");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("reads again when preferences change during the opening read", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const older = deferred<(typeof eleven)[]>();
  voice.catalog.mockResolvedValue([
    { id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true },
  ]);
  voice.credentials
    .mockReturnValueOnce(older.promise)
    .mockResolvedValue([{ ...eleven, voiceId: "sam" }]);
  voice.status.mockResolvedValue({ ready: true, provider: "elevenlabs" });
  voice.voices.mockResolvedValue([
    { id: "rachel", label: "Rachel" },
    { id: "sam", label: "Sam" },
  ]);
  const client = new QueryClient();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(
          <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />,
          client,
        ),
      );
    });
    expect(voice.credentials).toHaveBeenCalledTimes(1);
    await act(async () => spaceChanged("preferences", client));
    await act(async () => older.resolve([eleven]));
    expect(container.textContent).toContain("Sam");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("reopens with the cached providers and refreshes them in the background", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.catalog
    .mockReset()
    .mockResolvedValue([
      { id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true },
    ]);
  voice.credentials.mockReset().mockResolvedValue([eleven]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "elevenlabs" });
  voice.voices.mockReset().mockResolvedValue([{ id: "rachel", label: "Rachel" }]);
  const client = new QueryClient();
  const container = document.createElement("div");
  document.body.append(container);
  const mount = async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        withQueries(
          <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />,
          client,
        ),
      );
    });
    return root;
  };
  try {
    const first = await mount();
    await vi.waitFor(() => expect(container.textContent).toContain("Rachel"));
    await act(async () => first.unmount());

    let releaseCatalog: () => void = () => undefined;
    voice.catalog.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCatalog = () =>
            resolve([{ id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true }]);
        }),
    );
    const second = await mount();
    expect(container.querySelector('[aria-label="Loading voice providers…"]')).toBeNull();
    expect(container.textContent).toContain("ElevenLabs");
    expect(container.textContent).toContain("Rachel");
    expect(voice.catalog).toHaveBeenCalledTimes(2);
    await act(async () => releaseCatalog());
    await act(async () => second.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps the provider picked during a background refresh and only its voices", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const catalog = [
    { id: "fish-audio", name: "Fish Audio", description: "", transcribe: true },
    { id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true },
  ];
  voice.catalog.mockReset().mockResolvedValue(catalog);
  voice.credentials.mockReset().mockResolvedValue([fish, eleven]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "fish-audio" });
  voice.voices
    .mockReset()
    .mockImplementation(async ({ provider }: { provider?: string }) =>
      provider === "elevenlabs"
        ? [{ id: "rachel", label: "Rachel" }]
        : [{ id: "voice-1", label: "Aria" }],
    );
  const client = new QueryClient();
  const container = document.createElement("div");
  document.body.append(container);
  const mount = async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        withQueries(
          <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />,
          client,
        ),
      );
    });
    return root;
  };
  try {
    const first = await mount();
    await vi.waitFor(() => expect(container.textContent).toContain("Aria"));
    await act(async () => first.unmount());

    let releaseCatalog: () => void = () => undefined;
    voice.catalog.mockImplementationOnce(
      () => new Promise((resolve) => (releaseCatalog = () => resolve(catalog))),
    );
    const second = await mount();
    await choose(selects(container)[0], "ElevenLabs");
    await vi.waitFor(() => expect(container.textContent).toContain("Rachel"));
    await act(async () => releaseCatalog());
    await act(async () => {
      await Promise.resolve();
    });
    expect(selects(container)[0]?.textContent).toContain("ElevenLabs");
    expect(container.textContent).toContain("Rachel");
    expect(container.textContent).not.toContain("Aria");
    await act(async () => second.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows what a disconnect left, not a read sent before it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.catalog
    .mockReset()
    .mockResolvedValue([
      { id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true },
    ]);
  voice.credentials.mockReset().mockResolvedValue([eleven]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "elevenlabs" });
  voice.voices.mockReset().mockResolvedValue([{ id: "rachel", label: "Rachel" }]);
  voice.disconnect.mockReset().mockResolvedValue(undefined);
  const client = new QueryClient();
  const container = document.createElement("div");
  document.body.append(container);
  const mount = async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        withQueries(
          <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />,
          client,
        ),
      );
    });
    return root;
  };
  try {
    const first = await mount();
    await vi.waitFor(() => expect(container.textContent).toContain("Rachel"));
    await act(async () => first.unmount());

    // The revisit's background read still says connected when the disconnect lands.
    let releaseStale: () => void = () => undefined;
    voice.credentials
      .mockImplementationOnce(
        () => new Promise((resolve) => (releaseStale = () => resolve([eleven]))),
      )
      .mockResolvedValue([]);
    const second = await mount();
    const disconnect = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Disconnect",
    );
    if (!disconnect) throw new Error("Missing disconnect button");
    await act(async () => disconnect.click());
    await act(async () => releaseStale());
    await vi.waitFor(() =>
      expect(container.querySelector('input[placeholder="Paste your API key"]')).not.toBeNull(),
    );
    expect(voice.credentials).toHaveBeenCalledTimes(3);
    expect([...container.querySelectorAll("button")].map((b) => b.textContent)).not.toContain(
      "Disconnect",
    );
    await act(async () => second.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("retains a self-hosted server after disconnect even if the refresh fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const provider = "openai-compatible";
  const saved = {
    ...fish,
    provider,
    voiceId: "sky",
    endpoint: "https://speech.example.test/v1",
    sttEndpoint: "https://listen.example.test/v1",
    ttsModel: "speak",
    sttModel: "listen",
    streaming: true,
  };
  voice.catalog
    .mockReset()
    .mockResolvedValue([{ id: provider, name: "Self-hosted", serverEndpoint: true }]);
  voice.credentials.mockReset().mockResolvedValueOnce([saved]).mockRejectedValue({});
  voice.status.mockReset().mockResolvedValue({ ready: true, provider });
  voice.disconnect.mockReset().mockResolvedValue({ ok: true });
  voice.connect.mockReset().mockResolvedValue(saved);
  voice.discover.mockReset().mockResolvedValue({ models: [], voices: [] });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const click = (label: string) =>
    act(async () => {
      const button = [...container.querySelectorAll("button")].find(
        (item) => item.textContent === label,
      );
      if (!button) throw new Error(`Missing ${label}`);
      button.click();
    });
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => {}} />),
      );
    });
    await click("Disconnect");
    expect(container.textContent).toContain("Self-hosted (Disconnected)");
    expect(labelledInput(container, "Server URL").value).toBe(saved.endpoint);
    expect(labelledInput(container, "Transcription server URL").value).toBe(saved.sttEndpoint);
    expect(labelledInput(container, "Voice").value).toBe("sky");
    expect(container.querySelector('[aria-label="Hear a sample"]')).toBeNull();
    await click("Reconnect");
    expect(voice.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: saved.endpoint,
        sttBaseUrl: saved.sttEndpoint,
        voiceId: "sky",
        ttsModel: "speak",
        sttModel: "listen",
        streaming: true,
      }),
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("reports a disconnect as disconnected when the read after it fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.catalog
    .mockReset()
    .mockResolvedValue([
      { id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true },
    ]);
  // The first read opens the form; the one after the disconnect fails.
  voice.credentials.mockReset().mockResolvedValueOnce([eleven]).mockRejectedValue({});
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "elevenlabs" });
  voice.voices.mockReset().mockResolvedValue([{ id: "rachel", label: "Rachel" }]);
  voice.disconnect.mockReset().mockResolvedValue(undefined);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("ElevenLabs (Connected)"));
    const disconnect = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Disconnect",
    );
    if (!disconnect) throw new Error("Missing disconnect button");
    await act(async () => disconnect.click());
    await vi.waitFor(() => expect(voice.credentials).toHaveBeenCalledTimes(2));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not load voice settings",
    );
    expect(container.textContent).not.toContain("(Connected)");
    expect(container.querySelector('input[placeholder="Paste your API key"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("lets a background refresh update untouched fields but keeps edited ones", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const catalog = [
    {
      id: "openai-compatible",
      name: "Self-hosted",
      description: "",
      transcribe: true,
      freeformVoice: true,
    },
  ];
  const saved = {
    ...fish,
    provider: "openai-compatible",
    voiceId: "",
    endpoint: "http://127.0.0.1:8000/v1",
    ttsModel: "tts-old",
    sttModel: "stt-old",
  };
  voice.catalog.mockReset().mockResolvedValue(catalog);
  voice.credentials.mockReset().mockResolvedValue([saved]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "openai-compatible" });
  voice.voices.mockReset().mockResolvedValue([]);
  const client = new QueryClient();
  const container = document.createElement("div");
  document.body.append(container);
  const mount = async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        withQueries(
          <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />,
          client,
        ),
      );
    });
    return root;
  };
  try {
    const first = await mount();
    await vi.waitFor(() =>
      expect(labelledInput(container, "Server URL").value).toBe(saved.endpoint),
    );
    await act(async () => first.unmount());

    // Another device changed the saved models while this page was closed.
    let releaseCredentials: () => void = () => undefined;
    voice.credentials.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCredentials = () =>
            resolve([{ ...saved, ttsModel: "tts-new", sttModel: "stt-new" }]);
        }),
    );
    const second = await mount();
    const tts = labelledInput(container, "Speech model");
    expect(tts.value).toBe("tts-old");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(tts, "tts-typed");
      tts.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => releaseCredentials());
    await vi.waitFor(() =>
      expect(labelledInput(container, "Transcription model").value).toBe("stt-new"),
    );
    expect(labelledInput(container, "Speech model").value).toBe("tts-typed");
    await act(async () => second.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps a typed transcription key with the address it was typed for", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const saved = {
    ...fish,
    provider: "openai-compatible",
    voiceId: "",
    endpoint: "http://127.0.0.1:8000/v1",
    sttEndpoint: "http://127.0.0.1:9000/v1",
  };
  voice.catalog.mockReset().mockResolvedValue([
    {
      id: "openai-compatible",
      name: "Self-hosted",
      description: "",
      transcribe: true,
      freeformVoice: true,
    },
  ]);
  voice.credentials.mockReset().mockResolvedValue([saved]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "openai-compatible" });
  voice.voices.mockReset().mockResolvedValue([]);
  const client = new QueryClient();
  const container = document.createElement("div");
  document.body.append(container);
  const mount = async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        withQueries(
          <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />,
          client,
        ),
      );
    });
    return root;
  };
  try {
    const first = await mount();
    await vi.waitFor(() =>
      expect(labelledInput(container, "Transcription server URL").value).toBe(saved.sttEndpoint),
    );
    await act(async () => first.unmount());

    // Another device moved transcription while this page was closed.
    let releaseCredentials: () => void = () => undefined;
    voice.credentials.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCredentials = () =>
            resolve([{ ...saved, sttEndpoint: "http://127.0.0.1:9100/v1" }]);
        }),
    );
    const second = await mount();
    const key = labelledInput(container, "Transcription API key");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(key, "stt-test-key");
      key.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => releaseCredentials());
    await act(async () => {
      await Promise.resolve();
    });
    expect(labelledInput(container, "Transcription server URL").value).toBe(saved.sttEndpoint);
    await act(async () => second.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("picks a Space's own voice from the account's connections without managing them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.catalog
    .mockReset()
    .mockResolvedValue([
      { id: "fish-audio", name: "Fish Audio", description: "", transcribe: true },
    ]);
  voice.credentials.mockReset().mockResolvedValue([fish]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "fish-audio" });
  voice.voices.mockReset().mockResolvedValue([
    { id: "voice-1", label: "Aria" },
    { id: "voice-2", label: "Bo" },
  ]);
  voice.setVoice.mockReset().mockResolvedValue({ ready: true, provider: "fish-audio" });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="space" onClose={() => undefined} />),
      );
    });
    await vi.waitFor(() =>
      expect(container.querySelector('[aria-label="Hear a sample"]')).not.toBeNull(),
    );
    expect(voice.credentials).toHaveBeenCalledWith({ scope: "space" }, expect.anything());
    expect(voice.status).toHaveBeenCalledWith({ scope: "space" }, expect.anything());
    // The connection itself belongs to the account.
    expect(container.querySelector('input[type="password"]')).toBeNull();
    const buttons = [...container.querySelectorAll("button")].map((item) => item.textContent);
    expect(buttons).not.toContain("Disconnect");
    expect(buttons).not.toContain("Replace key");

    await choose(selects(container)[1], "Bo");
    expect(voice.setVoice).toHaveBeenCalledWith({
      scope: "space",
      voiceId: "voice-2",
      provider: "fish-audio",
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("saves a typed self-hosted voice on blur without dropping other unsaved edits", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const saved = {
    ...fish,
    provider: "openai-compatible",
    voiceId: "af_heart",
    endpoint: "http://127.0.0.1:8000/v1",
    ttsModel: "",
    sttModel: "",
  };
  voice.catalog.mockReset().mockResolvedValue([
    {
      id: "openai-compatible",
      name: "Self-hosted",
      description: "",
      transcribe: true,
      freeformVoice: true,
    },
  ]);
  voice.credentials.mockReset().mockResolvedValue([saved]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "openai-compatible" });
  voice.voices.mockReset().mockResolvedValue([{ id: "af_heart", label: "Heart" }]);
  voice.setVoice.mockReset().mockResolvedValue({ ready: true, provider: "openai-compatible" });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const blur = async (input: HTMLInputElement) => {
    await act(async () => {
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
  };
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    await vi.waitFor(() => expect(labelledInput(container, "Voice").value).toBe("af_heart"));

    await blur(labelledInput(container, "Voice"));
    await type(labelledInput(container, "Voice"), "  ");
    await blur(labelledInput(container, "Voice"));
    expect(voice.setVoice).not.toHaveBeenCalled();

    await type(labelledInput(container, "Transcription server URL"), "http://127.0.0.1:9000/v1");
    await type(labelledInput(container, "Voice"), " am_custom ");
    await blur(labelledInput(container, "Voice"));
    expect(voice.setVoice).toHaveBeenCalledWith({
      scope: "account",
      voiceId: "am_custom",
      provider: "openai-compatible",
    });
    await vi.waitFor(() => expect(voice.credentials).toHaveBeenCalledTimes(2));
    expect(labelledInput(container, "Transcription server URL").value).toBe(
      "http://127.0.0.1:9000/v1",
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("connects a keyless provider without asking for a key", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.catalog.mockResolvedValue([
    { id: "macos", name: "Server (Mac)", description: "", transcribe: false, keyless: true },
  ]);
  voice.credentials.mockResolvedValue([]);
  voice.status.mockResolvedValue({
    configured: false,
    ready: false,
    transcribe: false,
    provider: null,
    voiceId: "",
  });
  voice.connect.mockClear().mockResolvedValue({ ...fish, provider: "macos", hasKey: false });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    expect(container.textContent).not.toContain("API key");
    const connect = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Turn on",
    );
    expect(connect?.disabled).toBe(false);
    await act(async () => connect!.click());
    expect(voice.connect).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "macos", apiKey: "" }),
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["account", "space"] as const)(
  "activates a connected keyless provider with one voice in %s settings",
  async (scope) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    voice.catalog.mockResolvedValue([
      { id: "fish-audio", name: "Fish Audio", description: "", transcribe: true },
      { id: "macos", name: "Server (Mac)", description: "", transcribe: false, keyless: true },
    ]);
    voice.credentials.mockResolvedValue([
      fish,
      { ...eleven, id: "cred-macos", provider: "macos", voiceId: "Albert", transcribe: false },
    ]);
    voice.status.mockResolvedValue({ ready: true, provider: "fish-audio", voiceId: "voice-1" });
    voice.voices.mockResolvedValue([{ id: "Albert", label: "Albert" }]);
    const saved = { ready: true, provider: "macos", voiceId: "Albert" };
    voice.setVoice.mockClear().mockResolvedValue(saved);
    const client = new QueryClient();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          withQueries(
            <VoiceSettingsOverlay embedded scope={scope} onClose={() => undefined} />,
            client,
          ),
        );
      });
      await choose(selects(container)[0], "Server (Mac)");
      expect(voice.setVoice).toHaveBeenCalledExactlyOnceWith({
        scope,
        provider: "macos",
        voiceId: "Albert",
      });
      expect(container.textContent).not.toContain("API key");
      expect(container.textContent).not.toContain("Replace key");
      expect(selects(container).some((select) => select.textContent === "Albert")).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      client.clear();
      vi.unstubAllGlobals();
    }
  },
);

describe("the API key stays with the server URL it was typed for", () => {
  const saved = {
    ...fish,
    provider: "openai-compatible",
    voiceId: "",
    endpoint: "https://speech-a.example/v1",
    ttsModel: "saved-speech",
    sttModel: "",
  };
  const moved = { ...saved, endpoint: "https://speech-b.example/v1" };
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const reconnect = async (container: HTMLElement) => {
    const button = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Reconnect",
    );
    if (!button) throw new Error("Missing reconnect button");
    await act(async () => {
      button.click();
    });
  };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    voice.catalog.mockReset().mockResolvedValue([
      {
        id: "openai-compatible",
        name: "Self-hosted",
        description: "",
        transcribe: true,
        freeformVoice: true,
      },
    ]);
    voice.status.mockReset().mockResolvedValue({ ready: true, provider: "openai-compatible" });
    voice.voices.mockReset().mockResolvedValue([]);
    voice.connect.mockReset().mockResolvedValue(saved);
  });

  it("keeps it with its address when a reconnect's refresh finds another one", async () => {
    voice.credentials
      .mockReset()
      .mockResolvedValueOnce([saved])
      // Another device saves server B before the refresh that follows this connect.
      .mockResolvedValue([moved]);
    let releaseConnect: () => void = () => undefined;
    voice.connect.mockImplementationOnce(
      () => new Promise((resolve) => (releaseConnect = () => resolve(saved))),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
        );
      });
      await vi.waitFor(() =>
        expect(labelledInput(container, "Server URL").value).toBe(saved.endpoint),
      );
      await reconnect(container);
      await type(labelledInput(container, "API key"), "key-for-server-a");
      await act(async () => {
        releaseConnect();
      });
      await vi.waitFor(() => expect(voice.credentials).toHaveBeenCalledTimes(2));
      expect(labelledInput(container, "Server URL").value).toBe(saved.endpoint);
      expect(labelledInput(container, "API key").value).toBe("key-for-server-a");

      await reconnect(container);
      expect(voice.connect).toHaveBeenLastCalledWith(
        expect.objectContaining({ baseUrl: saved.endpoint, apiKey: "key-for-server-a" }),
      );
      // Saved with its address, the key no longer pins it: the form shows the saved server.
      await vi.waitFor(() => expect(voice.credentials).toHaveBeenCalledTimes(3));
      expect(labelledInput(container, "API key").value).toBe("");
      expect(labelledInput(container, "Server URL").value).toBe(moved.endpoint);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("keeps it with its address when the background read on open finds another one", async () => {
    const client = new QueryClient();
    voice.credentials.mockReset().mockResolvedValueOnce([saved]);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = async () => {
      await act(async () => {
        root.render(
          withQueries(
            <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />,
            client,
          ),
        );
      });
    };
    try {
      await render();
      await vi.waitFor(() =>
        expect(labelledInput(container, "Server URL").value).toBe(saved.endpoint),
      );
      await act(async () => root.render(null));
      // The revisit opens from the cache; its background read finds server B.
      let releaseRead: () => void = () => undefined;
      voice.credentials.mockImplementationOnce(
        () => new Promise((resolve) => (releaseRead = () => resolve([moved]))),
      );
      await render();
      expect(labelledInput(container, "Server URL").value).toBe(saved.endpoint);
      await type(labelledInput(container, "API key"), "key-for-server-a");
      await act(async () => {
        releaseRead();
      });
      await vi.waitFor(() => expect(voice.credentials).toHaveBeenCalledTimes(2));
      expect(labelledInput(container, "Server URL").value).toBe(saved.endpoint);

      await reconnect(container);
      expect(voice.connect).toHaveBeenLastCalledWith(
        expect.objectContaining({ baseUrl: saved.endpoint, apiKey: "key-for-server-a" }),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
it("follows cloud and personal defaults from another client and can reactivate the saved voice", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const cloud = { ready: true, provider: "elevenlabs", included: "active" };
  const personal = { ...cloud, included: "available" };
  voice.catalog.mockResolvedValue([{ id: "elevenlabs", name: "ElevenLabs", transcribe: true }]);
  voice.credentials.mockResolvedValue([eleven]);
  voice.status.mockResolvedValue(cloud);
  voice.voices.mockResolvedValue([{ id: "rachel", label: "Rachel" }]);
  voice.setVoice.mockClear().mockResolvedValue(personal);
  const client = new QueryClient();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        withQueries(
          <VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />,
          client,
        ),
      ),
    );
    expect(selects(container)[0]?.textContent).toContain("Cloud default");
    speak.mockClear();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Hear a sample"]')?.click(),
    );
    expect(speak).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ scope: "account" }),
    );
    voice.status.mockResolvedValue(personal);
    await act(async () => spaceChanged("preferences", client));
    expect(selects(container)[0]?.textContent).toContain("ElevenLabs");
    voice.status.mockResolvedValue(cloud);
    await act(async () => spaceChanged("preferences", client));
    expect(selects(container)[0]?.textContent).toContain("Cloud default");
    voice.status.mockResolvedValue({ ready: false, provider: null });
    await act(async () => spaceChanged("preferences", client));
    expect(selects(container)[0]?.textContent).toContain("Choose a provider");
    await choose(selects(container)[0], "ElevenLabs");
    expect(voice.setVoice).toHaveBeenCalledExactlyOnceWith({
      scope: "account",
      provider: "elevenlabs",
      voiceId: "rachel",
    });

    const stale = deferred<typeof personal>();
    voice.status.mockReturnValueOnce(stale.promise);
    await act(async () => spaceChanged("preferences", client));
    voice.setVoice.mockResolvedValue(cloud);
    await choose(selects(container)[0], "Cloud default");
    await act(async () => stale.resolve(personal));
    expect(selects(container)[0]?.textContent).toContain("Cloud default");
    const key = spaceQueries(null, null).voice.status.queryKey({ input: { scope: "account" } });
    expect(client.getQueryData(key)).toEqual(cloud);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
  }
});

it("discovers models and voices in the editable draft and keeps explicit choices on Connect", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const provider = "openai-compatible";
  const endpoint = "https://speech.example.test/v1";
  const sttEndpoint = "https://recognizer.example.test/v1";
  const saved = {
    ...fish,
    provider,
    endpoint,
    sttEndpoint,
    voiceId: "sky",
    streaming: true,
    ttsModel: "speak",
    sttModel: "listen",
  };
  voice.catalog.mockResolvedValue([{ id: provider, name: "Self-hosted", serverEndpoint: true }]);
  voice.credentials.mockReset().mockResolvedValueOnce([]).mockResolvedValue([saved]);
  voice.status.mockReset().mockResolvedValueOnce({ ready: false }).mockResolvedValue({
    ready: true,
    provider,
    voiceId: "sky",
    realtime: true,
  });
  voice.connect.mockReset().mockResolvedValue(saved);
  voice.setVoice.mockReset().mockResolvedValue({ ready: true, provider, voiceId: "rain" });
  voice.discover.mockReset().mockImplementation(async ({ list, ttsModel }) => ({
    models: list === "speech" ? ["speak", "narrate"] : ["listen"],
    voices:
      list === "voices" && ttsModel === "speak"
        ? [
            { id: "sky", label: "Sky" },
            { id: "rain", label: "Rain" },
          ]
        : [],
  }));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const client = new QueryClient();
  const type = async (label: string, value: string) => {
    await act(async () => {
      const input = labelledInput(container, label);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const discover = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => {}} />, client),
      );
    });
    await type("Server URL", "https://previous.example.test");
    await type("API key", "previous-key");
    await type("Server URL", endpoint);
    expect(labelledInput(container, "API key").value).toBe("");
    await type("API key", "speech-only-key");
    await type("Transcription server URL", sttEndpoint);
    await type("Transcription API key", "transcription-only-key");
    await discover();
    expect(voice.discover).toHaveBeenCalledWith(
      expect.objectContaining({
        list: "transcription",
        baseUrl: sttEndpoint,
        apiKey: "transcription-only-key",
      }),
    );
    expect(voice.discover).toHaveBeenCalledWith(
      expect.objectContaining({
        list: "speech",
        baseUrl: endpoint,
        apiKey: "speech-only-key",
      }),
    );
    await choose(selects(container)[1], "speak");
    await discover();
    expect(voice.discover).toHaveBeenCalledWith(
      expect.objectContaining({
        list: "voices",
        ttsModel: "speak",
        baseUrl: endpoint,
        apiKey: "speech-only-key",
      }),
    );
    await choose(selects(container)[2], "Sky");
    await choose(selects(container)[3], "listen");
    expect(voice.setVoice).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLElement>('[role="switch"]')?.click());
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Connect")
        ?.click(),
    );
    expect(voice.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceId: "sky",
        streaming: true,
        ttsModel: "speak",
        sttModel: "listen",
      }),
    );
    await discover();
    expect(voice.discover).toHaveBeenCalledWith(
      expect.objectContaining({
        list: "voices",
        ttsModel: "speak",
        credentialId: saved.id,
        apiKey: undefined,
      }),
    );
    expect(container.querySelector('[aria-label="Hear a sample"]')).not.toBeNull();
    await choose(selects(container)[2], "Rain");
    expect(voice.setVoice).toHaveBeenCalledWith({ scope: "account", provider, voiceId: "rain" });
    voice.disconnect.mockReset().mockResolvedValue({ ok: true });
    voice.credentials.mockResolvedValue([{ ...saved, disconnected: true }]);
    voice.status.mockResolvedValue({ ready: false, provider: null });
    voice.discover.mockClear();
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Disconnect")
        ?.click(),
    );
    await discover();
    expect(selects(container)).toHaveLength(4);
    expect(voice.discover).not.toHaveBeenCalled();
    voice.setVoice.mockClear();
    await choose(selects(container)[2], "Rain");
    expect(voice.setVoice).not.toHaveBeenCalled();
    await type("Server URL", "https://draft.example.test/v1");
    await discover();
    expect(voice.discover).not.toHaveBeenCalled();
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.queryKey),
      ),
    ).not.toContain("-only-key");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    voice.discover.mockReset().mockResolvedValue({ models: [], voices: [] });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
