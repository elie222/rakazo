import { describe, expect, it } from "vitest";
import { voiceConnectionForm, voiceProviderChoices } from "./voice-connection-ui.js";

const entry = {
  id: "xai",
  modelConnections: [{ id: "model-1", label: "xAI" }],
  modelSignIn: "Sign in",
};
const form = (
  credential: { hasKey: boolean; modelCredentialId?: string } | undefined,
  overrides: Partial<typeof entry> = {},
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
});

it("groups regions, opens the saved region and respects an explicit switch to an unconnected one", () => {
  const base = { description: "", transcribe: false };
  const catalog = [
    { ...base, id: "single", name: "Single" },
    { ...base, id: "a", name: "Speech A", region: { group: "Speech", label: "A" } },
    { ...base, id: "b", name: "Speech B", region: { group: "Speech", label: "B" } },
  ];
  const saved = [{ provider: "b" }];
  expect(voiceProviderChoices(catalog, "single", saved)).toEqual({
    providers: [
      { value: "single", label: "Single", connected: false },
      { value: "b", label: "Speech", connected: true },
    ],
    regions: [],
    hiddenSelfHosted: false,
  });
  const switched = voiceProviderChoices(catalog, "a", saved);
  expect(switched.providers[1]).toEqual({ value: "a", label: "Speech", connected: false });
  expect(switched.regions).toEqual([
    { value: "a", label: "A" },
    { value: "b", label: "B" },
  ]);
});
