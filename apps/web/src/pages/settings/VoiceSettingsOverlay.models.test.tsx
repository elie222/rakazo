// @vitest-environment jsdom

import type * as UiWeb from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const voice = vi.hoisted(() => ({
  catalog: vi.fn(),
  credentials: vi.fn(),
  status: vi.fn(),
  voices: vi.fn(),
  lookupVoice: vi.fn(),
  models: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  setVoice: vi.fn(),
  setSpeechModel: vi.fn(),
  setRealtimeModel: vi.fn(),
}));

const { speak, activeCall } = vi.hoisted(() => ({
  speak: vi.fn(async () => undefined),
  activeCall: { current: null as { phase: string } | null },
}));
vi.mock("../../lib/calls/tts.js", () => ({ speaker: { speak, state: {} } }));
vi.mock("../../lib/calls/call-session", () => ({ useCallSession: () => activeCall.current }));
vi.mock("../../lib/query/rpc", () => ({
  rpc: { voice },
  rpcForSpace: () => ({ voice }),
  createSpaceRpc: () => ({ voice }),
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
    Field: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    FieldLabel: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
      <label htmlFor={htmlFor}>{children}</label>
    ),
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    Disclosure,
    FormActions,
    OptionSelect,
    Switch,
    Label,
    useCopyText,
  };
});

import { VoiceSettingsOverlay } from "./VoiceSettingsOverlay";

const fish = {
  id: "cred-fish",
  provider: "fish-audio",
  hasKey: true,
  isDefault: true,
  voiceId: "voice-1",
  speechModel: "",
  transcribe: true,
};

function speechModelInput(container: HTMLElement): HTMLInputElement | undefined {
  return [...container.querySelectorAll("input")].find((input) => {
    const label = container.querySelector(`label[for="${input.id}"]`);
    return label?.textContent === "Speech model";
  });
}

function withQueries(ui: ReactNode, client = new QueryClient()) {
  client.setDefaultOptions({ queries: { retry: false } });
  return <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
}

it("offers the speech models a provider lists and follows the new model's voices", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const router = {
    ...fish,
    id: "cred-router",
    provider: "openrouter",
    voiceId: "alloy",
    speechModel: "openai/gpt-4o-mini-tts-2025-12-15",
  };
  voice.catalog.mockReset().mockResolvedValue([
    {
      id: "openrouter",
      name: "OpenRouter",
      description: "",
      transcribe: true,
      speechModel: true,
      speechModels: true,
      freeformVoice: true,
    },
  ]);
  voice.credentials.mockReset().mockResolvedValue([router]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "openrouter" });
  let model = router.speechModel;
  voice.voices.mockReset().mockImplementation(async () =>
    model === router.speechModel
      ? [
          { id: "alloy", label: "alloy" },
          { id: "nova", label: "nova" },
        ]
      : [{ id: "en_paul", label: "en_paul" }],
  );
  voice.models.mockReset().mockResolvedValue([
    { id: "mistralai/voxtral-mini-tts-2603", label: "Mistral: Voxtral" },
    { id: router.speechModel, label: "OpenAI: GPT-4o Mini TTS" },
  ]);
  voice.setSpeechModel.mockReset().mockImplementation(async (input: { speechModel: string }) => {
    model = input.speechModel;
    return { ...router, speechModel: input.speechModel, voiceId: "en_paul" };
  });
  voice.setVoice.mockReset().mockResolvedValue({ ready: true, provider: "openrouter" });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    const selects = () => [...container.querySelectorAll<HTMLElement>('[role="combobox"]')];
    // Provider, speech model and voice, once the model list has loaded.
    await vi.waitFor(() => expect(selects()).toHaveLength(3));
    expect(selects()[2]?.textContent).toContain("alloy");
    expect(speechModelInput(container)).toBeUndefined();
    const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];

    // A voice picked earlier must not keep the form from following the next model change.
    await act(async () => selects()[2]!.click());
    await act(async () =>
      options()
        .find((option) => option.textContent === "nova")!
        .click(),
    );
    expect(voice.setVoice).toHaveBeenCalledWith({
      scope: "account",
      voiceId: "nova",
      provider: "openrouter",
    });

    await act(async () => selects()[1]!.click());
    expect(options().map((option) => option.textContent)).toEqual([
      "Default",
      "Mistral: Voxtral",
      "OpenAI: GPT-4o Mini TTS",
    ]);
    await act(async () =>
      options()
        .find((option) => option.textContent === "Mistral: Voxtral")!
        .click(),
    );

    expect(voice.setSpeechModel).toHaveBeenCalledWith({
      scope: "account",
      provider: "openrouter",
      speechModel: "mistralai/voxtral-mini-tts-2603",
    });
    await vi.waitFor(() => expect(selects()[2]?.textContent).toContain("en_paul"));
    expect(voice.setVoice).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("offers the call models of a provider and follows the new model's voices", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const openai = { ...fish, id: "cred-openai", provider: "openai", voiceId: "onyx" };
  voice.catalog.mockReset().mockResolvedValue([
    {
      id: "openai",
      name: "OpenAI",
      description: "",
      transcribe: true,
      realtime: true,
      realtimeModels: [
        { id: "gpt-realtime", label: "GPT Realtime" },
        { id: "gpt-live", label: "GPT Live" },
      ],
    },
  ]);
  voice.credentials.mockReset().mockResolvedValue([openai]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "openai" });
  voice.voices.mockReset().mockResolvedValue([{ id: "onyx", label: "Onyx" }]);
  voice.setRealtimeModel.mockReset().mockImplementation(async () => {
    voice.voices.mockResolvedValue([{ id: "halo", label: "Halo" }]);
    return { ...openai, realtimeModel: "gpt-live", voiceId: "halo" };
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    const selects = () => [...container.querySelectorAll<HTMLElement>('[role="combobox"]')];
    await vi.waitFor(() => expect(selects()).toHaveLength(3));
    expect(selects()[2]?.textContent).toContain("GPT Realtime");

    await act(async () => selects()[2]!.click());
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((option) => option.textContent === "GPT Live")!
        .click(),
    );

    expect(voice.setRealtimeModel).toHaveBeenCalledWith({
      scope: "account",
      provider: "openai",
      realtimeModel: "gpt-live",
    });
    await vi.waitFor(() => expect(selects()[1]?.textContent).toContain("Halo"));
    expect(selects()[2]?.textContent).toContain("GPT Live");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("hides the call model picker and sample button on a ChatGPT-only live connection", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const openai = {
    ...fish,
    id: "cred-openai",
    provider: "openai",
    hasKey: false,
    modelCredentialId: "codex-1",
    voiceId: "cove",
    realtimeModel: "gpt-live-chatgpt",
    realtimeOnly: true,
  };
  voice.catalog.mockReset().mockResolvedValue([
    {
      id: "openai",
      name: "OpenAI",
      description: "",
      transcribe: true,
      realtime: true,
      modelConnection: true,
      modelConnections: [{ id: "codex-1", label: "OpenAI Codex" }],
      realtimeModels: [
        { id: "gpt-realtime", label: "GPT Realtime" },
        { id: "gpt-live", label: "GPT Live" },
        { id: "gpt-live-chatgpt", label: "GPT Live (ChatGPT)", modelProvider: "openai-codex" },
      ],
    },
  ]);
  voice.credentials.mockReset().mockResolvedValue([openai]);
  voice.status
    .mockReset()
    .mockResolvedValue({ ready: true, provider: "openai", realtime: true, realtimeOnly: true });
  voice.voices.mockReset().mockResolvedValue([{ id: "cove", label: "Cove" }]);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    const selects = () => [...container.querySelectorAll<HTMLElement>('[role="combobox"]')];
    await vi.waitFor(() => expect(selects()).toHaveLength(2));
    expect(selects()[1]?.textContent).toContain("Cove");
    expect(container.querySelector('[aria-label="Hear a sample"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("names the default speech model and lets a voice ID be checked and confirmed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  voice.catalog.mockReset().mockResolvedValue([
    {
      id: "fish-audio",
      name: "Fish Audio",
      description: "",
      transcribe: true,
      speechModel: true,
      speechModels: true,
      defaultSpeechModel: "model-default",
      voiceLookup: true,
    },
  ]);
  let savedVoiceId = fish.voiceId;
  voice.credentials
    .mockReset()
    .mockImplementation(async () => [{ ...fish, voiceId: savedVoiceId }]);
  voice.status.mockReset().mockResolvedValue({ ready: true, provider: "fish-audio" });
  voice.voices.mockReset().mockResolvedValue([{ id: "voice-1", label: "Starter" }]);
  voice.models.mockReset().mockResolvedValue([
    { id: "model-default", label: "Starter TTS" },
    { id: "model-pro", label: "Pro TTS" },
  ]);
  voice.lookupVoice.mockReset().mockResolvedValue({
    id: "custom-voice-42",
    label: "Morgan",
    description: "Warm · en",
  });
  voice.setVoice.mockReset().mockImplementation(async (input: { voiceId: string }) => {
    savedVoiceId = input.voiceId;
    return { ready: true, provider: "fish-audio", voiceId: input.voiceId };
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        withQueries(<VoiceSettingsOverlay embedded scope="account" onClose={() => undefined} />),
      );
    });
    const selects = () => [...container.querySelectorAll<HTMLElement>('[role="combobox"]')];
    await vi.waitFor(() => expect(selects()).toHaveLength(3));
    expect(selects()[1]?.textContent).toContain("Default (Starter TTS)");

    // Voice ID lookup stays folded until asked for.
    expect(container.querySelector('input[aria-label="Voice ID"]')).toBeNull();
    const revealLookup = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Or use a voice ID",
    );
    await act(async () => revealLookup!.click());

    const voiceIdField = container.querySelector<HTMLInputElement>('input[aria-label="Voice ID"]');
    expect(voiceIdField).not.toBeNull();
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(voiceIdField, "custom-voice-42");
      voiceIdField!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const checkButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Check",
    );
    await act(async () => checkButton!.click());
    expect(voice.lookupVoice).toHaveBeenCalledWith({
      scope: "account",
      provider: "fish-audio",
      voiceId: "custom-voice-42",
    });
    expect(container.textContent).toContain("Morgan");

    const confirmButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Use voice",
    );
    await act(async () => confirmButton!.click());
    expect(voice.setVoice).toHaveBeenCalledWith({
      scope: "account",
      voiceId: "custom-voice-42",
      provider: "fish-audio",
    });
    await vi.waitFor(() => expect(selects()[2]?.textContent).toContain("Morgan"));
    expect(container.querySelector('input[aria-label="Voice ID"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
