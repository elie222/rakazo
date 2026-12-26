import { describe, expect, it } from "vitest";
import type { VoiceCatalogEntry, VoiceCredential, VoiceStatus } from "./voice.js";
import {
  listedVoiceProviders,
  preferredVoiceMethod,
  voiceConnectionForm,
  voiceConnectionMethods,
} from "./voice-connection-ui.js";

const entry = {
  id: "xai",
  modelConnections: [{ id: "model-1", label: "xAI" }],
  modelSignIn: "Sign in",
};
const form = (
  credential: { hasKey: boolean; modelCredentialId?: string } | undefined,
  overrides: Partial<typeof entry> & { modelProvider?: string } = {},
) =>
  voiceConnectionForm({ entry: { ...entry, ...overrides }, credential, apiKey: "", baseUrl: "" });

describe("voiceConnectionForm", () => {
  it("offers the account's connections before voice connects, and nothing once linked", () => {
    expect(form(undefined)).toMatchObject({
      linked: false,
      modelConnections: entry.modelConnections,
      modelSignIn: undefined,
    });
    expect(form({ hasKey: false, modelCredentialId: "model-1" })).toEqual({
      linked: true,
      acceptsKey: true,
      canConnect: false,
      serverEndpoint: false,
      minKeyLength: 8,
      modelConnections: [],
      modelSignIn: undefined,
    });
    // A link that names no connection uses whichever the provider has.
    expect(form({ hasKey: false })).toMatchObject({ linked: true, modelConnections: [] });
  });

  it("lets a key-based voice connection move to a Models connection", () => {
    expect(form({ hasKey: true })).toMatchObject({
      linked: false,
      modelConnections: entry.modelConnections,
      modelSignIn: undefined,
    });
  });

  it("lets a working link move to another of the account's connections", () => {
    const two = [
      { id: "model-1", label: "xAI" },
      { id: "model-2", label: "xAI 2" },
    ];
    expect(
      form({ hasKey: false, modelCredentialId: "model-1" }, { modelConnections: two }),
    ).toEqual({
      linked: true,
      acceptsKey: true,
      canConnect: false,
      serverEndpoint: false,
      minKeyLength: 8,
      modelConnections: [two[1]],
      modelSignIn: undefined,
    });
    // A link that names no connection may be on either, so both are offered.
    expect(form({ hasKey: false }, { modelConnections: two })).toMatchObject({
      linked: true,
      modelConnections: two,
    });
  });

  it("offers the choices again once the model connection a link uses is gone", () => {
    const replacement = [{ id: "model-2", label: "xAI 2" }];
    expect(
      form({ hasKey: false, modelCredentialId: "model-1" }, { modelConnections: replacement }),
    ).toMatchObject({ linked: false, modelConnections: replacement, modelSignIn: undefined });
    for (const credential of [{ hasKey: false, modelCredentialId: "model-1" }, { hasKey: false }]) {
      expect(form(credential, { modelConnections: [] })).toMatchObject({
        linked: false,
        modelConnections: [],
        modelSignIn: "Sign in",
      });
    }
  });

  it("takes no key for a provider that always uses a Models connection", () => {
    expect(form(undefined, { modelProvider: "subscription" })).toMatchObject({
      acceptsKey: false,
      modelConnections: entry.modelConnections,
    });
  });
});

describe("ways to connect one provider", () => {
  const key: VoiceCatalogEntry = {
    id: "openai",
    name: "OpenAI",
    description: "",
    transcribe: true,
  };
  const plan: VoiceCatalogEntry = { ...key, id: "plan", alternativeTo: "openai" };
  const status = (provider: string | null) => ({ provider }) as VoiceStatus;
  const saved = (provider: string) => ({ provider }) as VoiceCredential;

  it("lists the provider once, and an alternative alone when its provider is missing", () => {
    expect(listedVoiceProviders([key, plan])).toEqual([key]);
    expect(voiceConnectionMethods([key, plan], "plan")).toEqual({
      listed: "openai",
      methods: [key, plan],
    });
    expect(listedVoiceProviders([plan])).toEqual([plan]);
    expect(voiceConnectionMethods([plan], "plan")).toEqual({ listed: "plan", methods: [plan] });
  });

  it("opens on the way in use, then a saved one, then one ready to use", () => {
    const ready = { ...plan, modelConnections: [{ id: "model-1", label: "Plan" }] };
    const both = [saved("openai"), saved("plan")];
    expect(preferredVoiceMethod([key, plan], "openai", status("plan"), both)).toBe("plan");
    expect(preferredVoiceMethod([key, ready], "openai", status(null), [saved("openai")])).toBe(
      "openai",
    );
    expect(preferredVoiceMethod([key, ready], "openai", status(null), [])).toBe("plan");
    expect(preferredVoiceMethod([key, plan], "openai", status(null), [])).toBe("openai");
  });
});
