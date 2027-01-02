// @vitest-environment ctrl-dom
import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import VoiceSettings from "../../app/(settings)/voice";
import { queryClient } from "../query/query";
import { saveDeviceVoiceEnabled } from "./device-voice";

const mocks = vi.hoisted(() => ({
  calls: vi.fn(),
  waiting: vi.fn(),
  greeting: vi.fn(),
  saveGreeting: vi.fn(),
  saveCalls: vi.fn(),
  saveWaiting: vi.fn(),
  cue: vi.fn(),
  focused: true,
  failStatus: false,
  loadDevice: vi.fn(),
  reads: [] as string[],
  rpc: null as null | ((method: string, input?: unknown) => Promise<unknown>),
  typed: {} as Record<string, (value: string) => void>,
  t: (text: string) => text,
}));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("expo-router", () => ({
  useFocusEffect: (callback: () => void) => {
    useEffect(() => {
      if (mocks.focused) callback();
    }, [callback, mocks.focused]);
  },
  useLocalSearchParams: () => ({}),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("../calls/call-sounds", () => ({
  loadCallSoundsEnabled: mocks.calls,
  loadWaitSoundEnabled: mocks.waiting,
  loadCallGreetingEnabled: mocks.greeting,
  saveCallGreetingEnabled: mocks.saveGreeting,
  saveCallSoundsEnabled: mocks.saveCalls,
  saveWaitSoundEnabled: mocks.saveWaiting,
  playCallCue: mocks.cue,
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-fixture",
  captureApiRequestContext: async () => ({ apiBase: "https://app.example.test", headers: {} }),
  rpc: async (method: string, input?: unknown) => {
    if (mocks.rpc) return mocks.rpc(method, input);
    if (mocks.failStatus && method === "voice/status") throw new Error("offline");
    mocks.reads.push(method);
    if (method === "voice/catalog")
      return [{ id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true }];
    return method === "voice/status" ? { configured: false, ready: false, provider: null } : [];
  },
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("./device-voice", () => ({
  loadDeviceVoiceEnabled: mocks.loadDevice,
  saveDeviceVoiceEnabled: vi.fn(),
}));
vi.mock("./voice", () => ({ speakText: vi.fn() }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({ destructive: "red" }) }));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({ destructive: "red" }),
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("../../components/ui/row-accessories", () => ({
  Checkmark: () => null,
  Chevron: () => null,
}));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/menu-picker", () => ({
  MenuPicker: ({
    choices,
    value,
    onChange,
    disabled,
  }: {
    disabled?: boolean;
    choices: { key: string; label: string }[];
    value: string;
    onChange: (key: string) => void;
  }) => (
    <div>
      {choices.map((choice) => (
        <button
          key={choice.key}
          type="button"
          disabled={disabled}
          aria-pressed={choice.key === value}
          onClick={() => onChange(choice.key)}
        >
          {choice.label}
          {choice.key === value ? <span data-testid="checkmark" /> : null}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../components/native/native-switch", () => ({
  NativeSwitch: (props: {
    accessibilityLabel: string;
    value: boolean;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label={props.accessibilityLabel}
      checked={props.value}
      disabled={props.disabled}
      onChange={(event) => props.onValueChange(event.target.checked)}
    />
  ),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View,
    ScrollView: View,
    Text: View,
    ActivityIndicator: () => null,
    TextInput: (props: {
      accessibilityLabel?: string;
      value?: string;
      onChangeText?: (value: string) => void;
    }) => {
      if (props.accessibilityLabel && props.onChangeText)
        mocks.typed[props.accessibilityLabel] = props.onChangeText;
      return (
        <input
          aria-label={props.accessibilityLabel}
          value={props.value ?? ""}
          onChange={(event) => props.onChangeText?.(event.target.value)}
        />
      );
    },
    Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
      <button type="button" onClick={onPress}>
        {children}
      </button>
    ),
    Platform: {
      OS: "ios",
      select: <T,>(values: { ios?: T; default?: T }) => values.ios ?? values.default,
    },
    StyleSheet: { create: (styles: unknown) => styles },
    useWindowDimensions: () => ({ fontScale: 1 }),
  };
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  queryClient.clear();
  mocks.focused = true;
  mocks.failStatus = false;
  mocks.loadDevice.mockReset().mockResolvedValue(false);
  mocks.reads.length = 0;
  mocks.rpc = null;
  mocks.calls.mockResolvedValue(true);
  mocks.waiting.mockResolvedValue(true);
  mocks.greeting.mockResolvedValue(true);
  mocks.saveGreeting.mockResolvedValue(undefined);
  mocks.saveCalls.mockResolvedValue(undefined);
  mocks.saveWaiting.mockResolvedValue(undefined);
  mocks.cue.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function render() {
  await act(async () => root.render(<VoiceSettings />));
}
function toggle(label: string) {
  return container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
}

it.each([
  ["Call sounds", "calls", "Waiting sound"],
  ["Waiting sound", "waiting", "Call sounds"],
  ["Call greeting", "greeting", "Call sounds"],
] as const)("keeps %s off and disabled when its read fails", async (label, read, other) => {
  mocks[read].mockRejectedValue(new Error("Could not load voice settings"));
  await render();
  expect(toggle(label).checked).toBe(false);
  expect(toggle(label).disabled).toBe(true);
  expect(toggle(other).checked).toBe(true);
  expect(toggle(other).disabled).toBe(false);
  expect(container.textContent).toContain("Could not load voice settings");
});

it("disables a previously loaded switch after a subsequent read failure", async () => {
  await render();
  expect(toggle("Call sounds").checked).toBe(true);
  mocks.focused = false;
  await render();
  mocks.calls.mockRejectedValue(new Error("Could not load voice settings"));
  mocks.focused = true;
  await render();
  expect(toggle("Call sounds").checked).toBe(false);
  expect(toggle("Call sounds").disabled).toBe(true);
});

it("previews only when call sounds are turned on and saved", async () => {
  mocks.calls.mockResolvedValue(false);
  await render();
  await act(async () => toggle("Call sounds").click());
  expect(mocks.saveCalls).toHaveBeenCalledWith(true);
  expect(mocks.cue).toHaveBeenCalledWith("start");
  await act(async () => toggle("Call sounds").click());
  expect(mocks.saveCalls).toHaveBeenLastCalledWith(false);
  expect(mocks.cue).toHaveBeenCalledTimes(1);
});

it("saves the call greeting switch without a preview", async () => {
  await render();
  expect(toggle("Call greeting").checked).toBe(true);
  await act(async () => toggle("Call greeting").click());
  expect(mocks.saveGreeting).toHaveBeenCalledWith(false);
  expect(toggle("Call greeting").checked).toBe(false);
  await act(async () => toggle("Call greeting").click());
  expect(mocks.saveGreeting).toHaveBeenLastCalledWith(true);
  expect(mocks.cue).not.toHaveBeenCalled();
});

it("keeps automatic call language off by default and restores the choice on reopen", async () => {
  const label = "Detect call language automatically";
  await render();
  expect(toggle(label).checked).toBe(false);
  await act(async () => toggle(label).click());
  await act(async () => root.render(null));
  await render();
  expect(toggle(label).checked).toBe(true);
  await act(async () => toggle(label).click());
  await act(async () => root.render(null));
  await render();
  expect(toggle(label).checked).toBe(false);
});

it("rolls a failed save back without playing a preview", async () => {
  mocks.calls.mockResolvedValue(false);
  mocks.saveCalls.mockRejectedValue(new Error("write failed"));
  await render();
  await act(async () => toggle("Call sounds").click());
  expect(toggle("Call sounds").checked).toBe(false);
  expect(mocks.cue).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Could not save that preference");
});

it("offers a retry when the first load fails, then loads the providers again", async () => {
  mocks.failStatus = true;
  await render();
  const retry = () =>
    [...container.querySelectorAll("button")].find((node) => node.textContent === "Retry");
  expect(container.textContent).toContain("offline");
  expect(container.textContent).not.toContain("ElevenLabs");
  const statusReads = () => mocks.reads.filter((method) => method === "voice/status").length;
  expect(statusReads()).toBe(0);

  mocks.failStatus = false;
  await act(async () => retry()!.click());
  expect(statusReads()).toBe(1);
  expect(container.textContent).toContain("ElevenLabs");
  expect(container.textContent).not.toContain("offline");
  expect(retry()).toBeUndefined();
});

it("clears a failed refresh's banner once a provider choice succeeds", async () => {
  mocks.loadDevice.mockResolvedValue(true);
  await render();
  expect(container.textContent).toContain("ElevenLabs");
  mocks.focused = false;
  await render();
  mocks.failStatus = true;
  mocks.focused = true;
  await render();
  expect(container.textContent).toContain("offline");

  mocks.failStatus = false;
  const provider = [...container.querySelectorAll("button")].find((node) =>
    node.textContent?.includes("ElevenLabs"),
  );
  await act(async () => provider!.click());
  expect(container.textContent).not.toContain("offline");
});

it("keeps Retry when saving 'This device' fails before the first load succeeds", async () => {
  mocks.failStatus = true;
  await render();
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((node) => node.textContent?.includes(label));
  expect(button("Retry")).toBeDefined();

  vi.mocked(saveDeviceVoiceEnabled).mockRejectedValueOnce(new Error("write failed"));
  await act(async () => button("This device")!.click());
  expect(container.textContent).toContain("write failed");
  expect(button("Retry")).toBeDefined();

  mocks.failStatus = false;
  await act(async () => button("Retry")!.click());
  expect(container.textContent).toContain("ElevenLabs");
  expect(button("Retry")).toBeUndefined();
});

it("keeps Retry when saving 'This device' succeeds before the first load does", async () => {
  mocks.failStatus = true;
  await render();
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((node) => node.textContent?.includes(label));
  await act(async () => button("This device")!.click());
  expect(saveDeviceVoiceEnabled).toHaveBeenCalledWith(true);
  expect(button("Retry")).toBeDefined();

  mocks.failStatus = false;
  await act(async () => button("Retry")!.click());
  expect(container.textContent).toContain("ElevenLabs");
  expect(button("Retry")).toBeUndefined();
});

it("keeps a device-voice read error after Retry reloads the providers", async () => {
  mocks.failStatus = true;
  mocks.loadDevice.mockRejectedValueOnce(new Error("device read failed"));
  await render();
  const retry = () =>
    [...container.querySelectorAll("button")].find((node) => node.textContent === "Retry");
  expect(container.textContent).toContain("device read failed");

  mocks.failStatus = false;
  await act(async () => retry()!.click());
  expect(container.textContent).toContain("ElevenLabs");
  expect(container.textContent).toContain("device read failed");
});

it("drops a speech model typed for the provider an opening refresh replaces", async () => {
  const catalog = [
    { id: "fish-audio", name: "Fish Audio", description: "", transcribe: true, speechModel: true },
    { id: "elevenlabs", name: "ElevenLabs", description: "", transcribe: true, speechModel: true },
  ];
  const credentials = [
    { provider: "fish-audio", speechModel: "s1" },
    { provider: "elevenlabs", speechModel: "eleven_v3" },
  ];
  let status: Promise<unknown> = Promise.resolve({
    configured: true,
    ready: true,
    provider: "fish-audio",
  });
  mocks.rpc = async (method) =>
    method === "voice/catalog"
      ? catalog
      : method === "voice/credentials"
        ? credentials
        : method === "voice/status"
          ? status
          : [];
  await render();
  const field = () =>
    container.querySelector<HTMLInputElement>('input[aria-label="Speech model"]')!;
  expect(field().value).toBe("s1");

  mocks.focused = false;
  await render();
  const switched = deferred<unknown>();
  status = switched.promise;
  mocks.focused = true;
  await render();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), "s2");
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(field().value).toBe("s2");
  // The handler of the field as it showed Fish Audio, for typing that lands after the switch.
  const typeIntoFish = mocks.typed["Speech model"]!;

  await act(async () =>
    switched.resolve({ configured: true, ready: true, provider: "elevenlabs" }),
  );
  expect(field().value).toBe("eleven_v3");
  await act(async () => typeIntoFish("s3"));
  expect(field().value).toBe("eleven_v3");
});

it("picks a listed speech model and moves to a voice the new model has", async () => {
  const catalog = [
    {
      id: "openrouter",
      name: "OpenRouter",
      description: "",
      transcribe: true,
      speechModel: true,
      speechModels: true,
      freeformVoice: true,
    },
  ];
  let speechModel = "openai/tts";
  const calls: Array<[string, unknown]> = [];
  const credential = () => ({ id: "cred", provider: "openrouter", voiceId: "alloy", speechModel });
  mocks.rpc = async (method, input) => {
    calls.push([method, input]);
    if (method === "voice/catalog") return catalog;
    if (method === "voice/credentials")
      return [{ ...credential(), voiceId: speechModel === "openai/tts" ? "alloy" : "en_paul" }];
    if (method === "voice/status")
      return { configured: true, ready: true, provider: "openrouter", voiceId: "alloy" };
    if (method === "voice/models")
      return [
        { id: "openai/tts", label: "OpenAI TTS" },
        { id: "mistral/voxtral", label: "Voxtral" },
      ];
    if (method === "voice/voices")
      return speechModel === "openai/tts"
        ? [{ id: "alloy", label: "alloy" }]
        : [{ id: "en_paul", label: "en_paul" }];
    if (method === "voice/setSpeechModel") {
      speechModel = (input as { speechModel: string }).speechModel;
      return { ...credential(), voiceId: "en_paul" };
    }
    if (method === "voice/setVoice")
      return { configured: true, ready: true, provider: "openrouter" };
    return [];
  };
  await render();
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((node) => node.textContent?.startsWith(label));
  expect(button("Default")).toBeTruthy();
  expect(button("Voxtral")).toBeTruthy();

  await act(async () => button("Voxtral")!.click());

  expect(calls).toContainEqual([
    "voice/setSpeechModel",
    { provider: "openrouter", scope: "account", speechModel: "mistral/voxtral" },
  ]);
  expect(calls.some(([method]) => method === "voice/setVoice")).toBe(false);
  expect(button("Voxtral")?.getAttribute("aria-pressed")).toBe("true");
  expect(button("en_paul")?.getAttribute("aria-pressed")).toBe("true");
});

it("lists This device after voice providers and warns about quality only when selected", async () => {
  await render();
  const labels = [...container.querySelectorAll("button")].map((node) => node.textContent);
  expect(labels.indexOf("ElevenLabs")).toBeLessThan(labels.indexOf("This device"));
  expect(container.textContent).not.toContain("System voice quality varies by device");

  mocks.loadDevice.mockResolvedValue(true);
  mocks.focused = false;
  await render();
  mocks.focused = true;
  await render();
  expect(container.textContent).toContain("System voice quality varies by device");
});

it("picks the call model and offers the voices it speaks", async () => {
  const catalog = [
    {
      id: "openai",
      name: "OpenAI",
      description: "",
      realtime: true,
      realtimeModels: [
        { id: "gpt-realtime", label: "GPT Realtime" },
        { id: "gpt-live", label: "GPT Live 1.2" },
        { id: "gpt-live-1.1", label: "GPT Live 1.1" },
      ],
    },
  ];
  let newest = false;
  let offline = false;
  const calls: Array<[string, unknown]> = [];
  const credential = () => ({
    id: "cred",
    provider: "openai",
    voiceId: newest ? "senda" : "marin",
    ...(newest ? { realtimeModel: "gpt-live" } : {}),
  });
  mocks.rpc = async (method, input) => {
    calls.push([method, input]);
    if (method === "voice/catalog") return catalog;
    if (method === "voice/credentials") return [credential()];
    if (method === "voice/status")
      return { configured: true, ready: true, provider: "openai", voiceId: "marin" };
    if (method === "voice/voices" && offline) throw new Error("connection lost");
    if (method === "voice/voices")
      return newest ? [{ id: "senda", label: "Senda" }] : [{ id: "marin", label: "Marin" }];
    if (method === "voice/setRealtimeModel") {
      newest = (input as { realtimeModel: string }).realtimeModel === "gpt-live";
      return credential();
    }
    return [];
  };
  await render();
  const pressed = (label: string) =>
    [...container.querySelectorAll("button")]
      .find((node) => node.textContent?.startsWith(label))
      ?.getAttribute("aria-pressed");
  const pick = (label: string) =>
    act(async () =>
      [...container.querySelectorAll("button")]
        .find((node) => node.textContent?.startsWith(label))!
        .click(),
    );
  expect(pressed("GPT Realtime")).toBe("true");

  await pick("GPT Live 1.2");

  expect(calls).toContainEqual([
    "voice/setRealtimeModel",
    { provider: "openai", scope: "account", realtimeModel: "gpt-live" },
  ]);
  expect(pressed("GPT Live 1.2")).toBe("true");
  expect(pressed("Senda")).toBe("true");
  expect(pressed("Marin")).toBeUndefined();

  await pick("GPT Realtime");
  expect(pressed("GPT Realtime")).toBe("true");
  expect(pressed("Marin")).toBe("true");

  offline = true;
  await pick("GPT Live 1.2");
  expect(pressed("Marin")).toBeUndefined();
  expect(container.textContent).toContain("connection lost");

  // Reopening paints from the cache, which must not hold the old model's voices either.
  await act(async () => root.render(null));
  await render();
  expect(pressed("Marin")).toBeUndefined();
});

it("offers standard voices first and still names a saved community voice", async () => {
  const standard = [{ id: "std-1", label: "Ava", standard: true }];
  const community = [
    { id: "com-1", label: "Morgan" },
    { id: "com-2", label: "Casey" },
  ];
  const calls: Array<[string, unknown]> = [];
  let late: Promise<unknown> | undefined;
  mocks.rpc = async (method, input) => {
    calls.push([method, input]);
    if (method === "voice/catalog")
      return [
        {
          id: "fish-audio",
          name: "Fish Audio",
          description: "",
          transcribe: true,
          standardVoices: true,
          voiceLookup: true,
        },
      ];
    if (method === "voice/credentials")
      return [{ id: "cred", provider: "fish-audio", voiceId: "com-1" }];
    if (method === "voice/status")
      return { configured: true, ready: true, provider: "fish-audio", voiceId: "com-1" };
    if (method === "voice/lookupVoice") return community[0];
    if (method === "voice/voices")
      return (input as { standardOnly?: boolean }).standardOnly ? standard : (late ?? community);
    return [];
  };
  const sent = (name: string) =>
    calls.filter(([method]) => method === name).map(([, input]) => input);
  const filter = () => toggle("Standard voices only");
  const listed = () =>
    [...container.querySelectorAll("button[aria-pressed]")]
      .map((node) => node.textContent)
      .filter((label) => label !== "Fish Audio" && label !== "This device");
  await render();
  expect(filter().checked).toBe(true);
  expect(sent("voice/voices")).toEqual([
    { provider: "fish-audio", scope: "account", standardOnly: true },
  ]);
  expect(listed()).toEqual(["Morgan", "Ava"]);

  await act(async () => filter().click());
  expect(filter().checked).toBe(false);
  expect(listed()).toEqual(["Morgan", "Casey"]);

  await act(async () => filter().click());
  const held = deferred<unknown>();
  late = held.promise;
  await act(async () => filter().click());
  await act(async () => filter().click());
  await act(async () => held.resolve(community));
  expect(filter().checked).toBe(true);
  expect(listed()).toEqual(["Morgan", "Ava"]);
  expect(sent("voice/lookupVoice")).toEqual([
    { provider: "fish-audio", scope: "account", voiceId: "com-1" },
  ]);
  expect(sent("voice/setVoice")).toEqual([]);
});
