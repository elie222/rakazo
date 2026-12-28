import { describe, expect, it, vi } from "vitest";
import { serializeModelSecret } from "../models/model-secret.js";
import { FakeMediaGenerationProvider } from "./media-generation-provider.js";
import type { MediaSource, MediaSourceDeps } from "./media-sources.js";
import { mediaVideoProviderForSource, resolveRunMediaSources } from "./media-sources.js";

const scope = { userId: "owner", spaceId: "space" };

type Connection = { id: string; provider: string };

/** `connections` are newest first, as the lookup orders them. */
function deps(
  connections: Connection | Connection[] | null,
  chosen: Array<{ role: string; credentialId: string; modelId: string }> = [],
): MediaSourceDeps {
  const list = connections === null ? [] : [connections].flat();
  return {
    prisma: {
      userModelCredential: {
        findFirst: vi.fn(async ({ where }: { where: { id?: string } }) => {
          const found = list.find((connection) => !where.id || connection.id === where.id);
          return found ? { ...found, secretId: "secret" } : null;
        }),
        findMany: vi.fn(async () => list.map((connection) => ({ ...connection, label: "Key" }))),
      },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      userModelRoleChoice: {
        findMany: vi.fn(async () =>
          chosen.map((row) => ({
            ...row,
            position: 0,
            credentialId: row.credentialId || null,
            provider:
              row.modelId === "none"
                ? "none"
                : (list.find((item) => item.id === row.credentialId)?.provider ?? "openai"),
            thinkingLevel: null,
            creditOfferingId: null,
          })),
        ),
      },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret", ciphertext: "sealed" }) },
    } as unknown as MediaSourceDeps["prisma"],
    secretStore: {
      load: vi.fn(async () => serializeModelSecret({ kind: "api_key", key: "fake-key" })),
    },
    mediaGeneration: new FakeMediaGenerationProvider(),
  };
}

const settle = async (source: MediaSource | undefined) => {
  const resolved = await source?.();
  return resolved && { record: resolved.record, provider: resolved.provider.id };
};

describe("run media sources", () => {
  it("only sends pictures to a compatible server when its image model was chosen", async () => {
    const server = { id: "server", provider: "openai-compatible" };
    const keys = [server, { id: "older", provider: "openai" }];
    const automatic = await resolveRunMediaSources(deps(keys), scope);
    expect((await automatic.image?.())?.record).toMatchObject({ connectionId: "older" });
    const saved = deps(keys, [
      { role: "image", credentialId: "server", modelId: "dall-e-studio/draw v2" },
    ]);
    saved.secretStore.load = async () =>
      serializeModelSecret({ kind: "openai_compatible", baseUrl: "https://gateway.example/v1" });
    const selected = await resolveRunMediaSources(saved, scope);
    const resolved = await selected.image?.();
    expect(resolved?.record).toEqual({
      kind: "connection",
      connectionId: "server",
      model: "dall-e-studio/draw v2",
    });
    expect(resolved?.provider.capabilities).toMatchObject({ imageEdits: true, video: false });
    saved.secretStore.load = async () => "not a compatible credential";
    const unavailable = await resolveRunMediaSources(saved, scope);
    expect(await unavailable.image?.()).toBeUndefined();
    vi.mocked(saved.prisma.userModelCredential.findMany).mockResolvedValue([]);
    expect((await resolveRunMediaSources(saved, scope)).image).toBeUndefined();
  });

  it("reopens a video job on its chosen server and never substitutes hosted video when blocked", async () => {
    const server = { id: "server", provider: "openai-compatible" };
    const saved = deps(server, [{ role: "video", credentialId: server.id, modelId: "lab/clip" }]);
    saved.secretStore.load = async () =>
      serializeModelSecret({
        kind: "openai_compatible",
        baseUrl: "https://gateway.example/openai/v1",
      });
    const automatic = await resolveRunMediaSources(deps(server), scope);
    expect((await settle(automatic.video))?.record).toEqual({ kind: "hosted" });
    const selected = await resolveRunMediaSources(saved, scope);
    const source = await selected.video?.();
    expect(source?.record).toMatchObject({
      kind: "connection",
      connectionId: server.id,
      model: "lab/clip",
    });
    expect(source?.provider.capabilities).toMatchObject({ images: false, video: true });
    const resumed = await mediaVideoProviderForSource(saved, scope, source!.record);
    expect(resumed?.capabilities.video).toBe(true);
    saved.secretStore.load = async () =>
      serializeModelSecret({
        kind: "openai_compatible",
        baseUrl: "https://other.example/openai/v1",
      });
    expect(await mediaVideoProviderForSource(saved, scope, source!.record)).toBeUndefined();
    saved.secretStore.load = async () => "unusable";
    const unavailable = await resolveRunMediaSources(saved, scope);
    expect(await unavailable.video?.()).toBeUndefined();
    vi.mocked(saved.prisma.userModelCredential.findMany).mockResolvedValue([]);
    expect((await resolveRunMediaSources(saved, scope)).video).toBeUndefined();
  });

  it("makes images with the owner's connection and leaves video it cannot make to the deployment", async () => {
    const sources = await resolveRunMediaSources(
      deps({ id: "connection", provider: "openai" }),
      scope,
    );
    expect(await settle(sources.image)).toEqual({
      record: { kind: "connection", connectionId: "connection", model: "gpt-image-2" },
      provider: "openai",
    });
    expect(await settle(sources.video)).toEqual({ record: { kind: "hosted" }, provider: "fake" });
  });

  it("uses an older connection for video when the newest one makes only images", async () => {
    const sources = await resolveRunMediaSources(
      deps([
        { id: "newer", provider: "openai" },
        { id: "older", provider: "openrouter" },
      ]),
      scope,
    );
    expect(await settle(sources.image)).toMatchObject({ provider: "openai" });
    expect(await settle(sources.video)).toEqual({
      record: { kind: "connection", connectionId: "older", model: "google/veo-3.1-lite" },
      provider: "openrouter",
    });
  });

  it("uses the deployment's provider when the owner has no connection that makes media", async () => {
    const sources = await resolveRunMediaSources(deps(null), scope);
    expect(await settle(sources.image)).toEqual({ record: { kind: "hosted" }, provider: "fake" });
    expect(await settle(sources.video)).toEqual({ record: { kind: "hosted" }, provider: "fake" });
  });

  it("falls back to the deployment when the connection holds no usable key", async () => {
    const broken = deps({ id: "connection", provider: "openai" });
    broken.secretStore.load = async () =>
      serializeModelSecret({ kind: "oauth", reconnectRequired: true });
    const sources = await resolveRunMediaSources(broken, scope);
    expect(await settle(sources.image)).toEqual({ record: { kind: "hosted" }, provider: "fake" });
  });

  it("makes media with the model the owner chose on that connection", async () => {
    const sources = await resolveRunMediaSources(
      deps({ id: "connection", provider: "openrouter" }, [
        { role: "video", credentialId: "connection", modelId: "google/veo-3.1-fast" },
      ]),
      scope,
    );
    expect((await sources.video?.())?.record).toEqual({
      kind: "connection",
      connectionId: "connection",
      model: "google/veo-3.1-fast",
    });
  });

  it("rebuilds a saved job's provider from its connection, and none once it is gone", async () => {
    const source = { kind: "connection" as const, connectionId: "connection", model: "m" };
    const live = deps({ id: "connection", provider: "openai" });
    expect((await mediaVideoProviderForSource(live, scope, source))?.id).toBe("openai");
    expect(await mediaVideoProviderForSource(deps(null), scope, source)).toBeUndefined();
  });

  it("uses the main ChatGPT subscription model for images when no dedicated image model is set or after removal", async () => {
    const codexDeps = deps(
      [
        { id: "openrouter", provider: "openrouter" },
        { id: "codex", provider: "openai-codex" },
      ],
      [
        { role: "main", credentialId: "codex", modelId: "gpt-6.3-astra" },
        { role: "image", credentialId: "", modelId: "none" },
      ],
    );
    codexDeps.secretStore.load = async () =>
      serializeModelSecret({
        kind: "oauth",
        credential: {
          type: "oauth",
          access: "access-token",
          refresh: "refresh-token",
          expires: Date.now() + 60 * 60 * 1000,
          accountId: "acct-1",
        },
      });
    const sources = await resolveRunMediaSources(codexDeps, scope);
    expect(await settle(sources.image)).toEqual({
      record: { kind: "connection", connectionId: "codex", model: "gpt-6.3-astra" },
      provider: "openai-codex",
    });
  });

  it("turns off image generation when explicitly removed, even after disconnecting the last connection", async () => {
    for (const connections of [[{ id: "openrouter", provider: "openrouter" }], null]) {
      const removed = deps(connections, [{ role: "image", credentialId: "", modelId: "none" }]);
      const sources = await resolveRunMediaSources(removed, scope);
      expect(sources.image).toBeUndefined();
    }
  });

  it("does not fall back to a personal ChatGPT subscription when an organization model is selected", async () => {
    const base = deps(
      [{ id: "codex", provider: "openai-codex" }],
      [
        { role: "main", credentialId: "codex", modelId: "gpt-6.3-astra" },
        { role: "image", credentialId: "", modelId: "none" },
      ],
    );
    const orgDeps: MediaSourceDeps = {
      ...base,
      prisma: {
        ...base.prisma,
        spaceMember: {
          findUnique: vi.fn().mockResolvedValue({
            organizationModelConnectionId: "org-conn",
            organizationModelProvider: "anthropic",
            organizationModelId: "claude-sonnet-5-5",
          }),
        } as unknown as NonNullable<MediaSourceDeps["prisma"]["spaceMember"]>,
      },
    };
    const sources = await resolveRunMediaSources(orgDeps, scope);
    expect(sources.image).toBeUndefined();
  });
});
