import { describe, expect, it, vi } from "vitest";
import { serializeModelSecret } from "../models/model-secret.js";
import { FakeMediaGenerationProvider } from "./media-generation-provider.js";
import type { MediaSource, MediaSourceDeps } from "./media-sources.js";
import {
  MediaConnectionRefreshError,
  mediaVideoProviderForSource,
  resolveRunMediaSources,
} from "./media-sources.js";

const scope = { userId: "owner", spaceId: "space" };

type Connection = { id: string; provider: string };

/** `connections` are newest first, as the lookup orders them. */
function deps(
  connections: Connection | Connection[] | null,
  chosen: Array<{ role: string; credentialId: string; modelId: string; position?: number }> = [],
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
        findMany: vi.fn(async ({ where }: { where: { role: string } }) =>
          chosen
            .filter((row) => row.role === where.role)
            .map((row) => ({
              ...row,
              position: row.position ?? 0,
              provider: list.find((item) => item.id === row.credentialId)?.provider ?? "openai",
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

  it("uses an xAI OAuth sign-in for image generation when the token is fresh", async () => {
    const xai = deps({ id: "xai-sub", provider: "xai" });
    xai.secretStore.load = async () =>
      serializeModelSecret({
        kind: "oauth",
        credential: {
          type: "oauth",
          access: "xai-access-token",
          refresh: "xai-refresh-token",
          expires: Date.now() + 3_600_000,
        },
      });
    const sources = await resolveRunMediaSources(xai, scope);
    expect(await settle(sources.image)).toEqual({
      record: { kind: "connection", connectionId: "xai-sub", model: "grok-imagine-image-2.0" },
      provider: "xai",
    });
    expect(await settle(sources.video)).toEqual({ record: { kind: "hosted" }, provider: "fake" });
  });

  it("resolves an xAI OAuth sign-in through the locked credential refresh path when full store deps exist", async () => {
    const xai = deps({ id: "xai-sub", provider: "xai" });
    xai.prisma.$transaction = vi.fn() as unknown as MediaSourceDeps["prisma"]["$transaction"];
    xai.secretStore.put = vi.fn();
    xai.secretStore.delete = vi.fn();
    xai.secretStore.isRemote = () => false;
    xai.secretStore.load = async () =>
      serializeModelSecret({
        kind: "oauth",
        credential: {
          type: "oauth",
          access: "xai-locked-token",
          refresh: "xai-refresh-token",
          expires: Date.now() + 3_600_000,
        },
      });
    const sources = await resolveRunMediaSources(xai, scope);
    expect(await settle(sources.image)).toEqual({
      record: { kind: "connection", connectionId: "xai-sub", model: "grok-imagine-image-2.0" },
      provider: "xai",
    });
  });

  it("falls back to the deployment for an xAI OAuth sign-in that needs reconnect or is expired without refresh", async () => {
    const reconnect = deps({ id: "xai-sub", provider: "xai" });
    reconnect.secretStore.load = async () =>
      serializeModelSecret({ kind: "oauth", reconnectRequired: true });
    expect(await settle((await resolveRunMediaSources(reconnect, scope)).image)).toEqual({
      record: { kind: "hosted" },
      provider: "fake",
    });

    const expired = deps({ id: "xai-sub", provider: "xai" });
    expired.secretStore.load = async () =>
      serializeModelSecret({
        kind: "oauth",
        credential: {
          type: "oauth",
          access: "stale-token",
          refresh: "xai-refresh-token",
          expires: Date.now() - 1_000,
        },
      });
    expect(await settle((await resolveRunMediaSources(expired, scope)).image)).toEqual({
      record: { kind: "hosted" },
      provider: "fake",
    });
  });

  it("propagates transient xAI OAuth refresh failures instead of falling back to hosted credits", async () => {
    const xai = deps({ id: "xai-sub", provider: "xai" });
    xai.prisma.$transaction = vi
      .fn()
      .mockRejectedValue(
        new Error("temporary refresh failure"),
      ) as unknown as MediaSourceDeps["prisma"]["$transaction"];
    xai.secretStore.put = vi.fn();
    xai.secretStore.delete = vi.fn();
    xai.secretStore.isRemote = () => false;
    xai.secretStore.load = async () =>
      serializeModelSecret({
        kind: "oauth",
        credential: {
          type: "oauth",
          access: "stale-token",
          refresh: "xai-refresh-token",
          expires: Date.now() - 1_000,
        },
      });
    const sources = await resolveRunMediaSources(xai, scope);
    await expect(sources.image?.()).rejects.toBeInstanceOf(MediaConnectionRefreshError);
  });

  it("uses an openai-codex OAuth sign-in for image generation and matches the run's model provider when unpinned", async () => {
    const both = deps([
      { id: "xai-newer", provider: "xai" },
      { id: "codex-older", provider: "openai-codex" },
    ]);
    both.secretStore.load = async () =>
      serializeModelSecret({
        kind: "oauth",
        credential: {
          type: "oauth",
          access: "oauth-token",
          refresh: "oauth-refresh",
          expires: Date.now() + 3_600_000,
        },
      });

    // Without a preferred run model, newest connection wins.
    expect(await settle((await resolveRunMediaSources(both, scope)).image)).toEqual({
      record: { kind: "connection", connectionId: "xai-newer", model: "grok-imagine-image-2.0" },
      provider: "xai",
    });

    // When the run uses openai-codex and no image model is pinned, it matches openai-codex.
    expect(
      await settle(
        (
          await resolveRunMediaSources(both, scope, {
            credentialId: "codex-older",
            provider: "openai-codex",
          })
        ).image,
      ),
    ).toEqual({
      record: { kind: "connection", connectionId: "codex-older", model: "gpt-6.1-sol" },
      provider: "openai-codex",
    });

    // When primary is unset (Same as bot's model) and fallbacks are saved, the bot's own
    // image-capable provider runs first, while a non-image bot uses the ordered fallbacks.
    const withFallbacks = deps(
      [
        { id: "xai-newer", provider: "xai" },
        { id: "codex-older", provider: "openai-codex" },
      ],
      [{ role: "image", position: 1, credentialId: "codex-older", modelId: "gpt-6.1-sol" }],
    );
    withFallbacks.secretStore.load = both.secretStore.load;
    expect(
      await settle(
        (
          await resolveRunMediaSources(withFallbacks, scope, {
            credentialId: "xai-newer",
            provider: "xai",
          })
        ).image,
      ),
    ).toEqual({
      record: { kind: "connection", connectionId: "xai-newer", model: "grok-imagine-image-2.0" },
      provider: "xai",
    });
    expect(
      await settle(
        (
          await resolveRunMediaSources(withFallbacks, scope, {
            credentialId: "anthropic-cred",
            provider: "anthropic",
          })
        ).image,
      ),
    ).toEqual({
      record: { kind: "connection", connectionId: "codex-older", model: "gpt-6.1-sol" },
      provider: "openai-codex",
    });

    // An explicit pinned primary choice (position 0) overrides the run's model provider.
    const pinned = deps(
      [
        { id: "xai-newer", provider: "xai" },
        { id: "codex-older", provider: "openai-codex" },
      ],
      [
        {
          role: "image",
          position: 0,
          credentialId: "xai-newer",
          modelId: "grok-imagine-image-2.0",
        },
      ],
    );
    pinned.secretStore.load = both.secretStore.load;
    expect(
      await settle(
        (
          await resolveRunMediaSources(pinned, scope, {
            credentialId: "codex-older",
            provider: "openai-codex",
          })
        ).image,
      ),
    ).toEqual({
      record: { kind: "connection", connectionId: "xai-newer", model: "grok-imagine-image-2.0" },
      provider: "xai",
    });

    // When a saved fallback is on the bot's own connection, its chosen model is kept.
    const sameConnection = deps(
      [{ id: "openai-conn", provider: "openai" }],
      [{ role: "image", position: 1, credentialId: "openai-conn", modelId: "gpt-image-1-mini" }],
    );
    expect(
      await settle(
        (
          await resolveRunMediaSources(sameConnection, scope, {
            credentialId: "openai-conn",
            provider: "openai",
          })
        ).image,
      ),
    ).toEqual({
      record: { kind: "connection", connectionId: "openai-conn", model: "gpt-image-1-mini" },
      provider: "openai",
    });

    // When fallback #1's credential needs reconnect, resolution advances to fallback #2.
    const fallbackChain = deps(
      [
        { id: "xai-broken", provider: "xai" },
        { id: "openai-ok", provider: "openai" },
      ],
      [
        {
          role: "image",
          position: 1,
          credentialId: "xai-broken",
          modelId: "grok-imagine-image-2.0",
        },
        { role: "image", position: 2, credentialId: "openai-ok", modelId: "gpt-image-1-mini" },
      ],
    );
    fallbackChain.prisma.userModelCredential.findFirst = vi.fn(
      async ({ where }: { where: { id?: string } }) => ({
        id: where.id ?? "xai-broken",
        provider: where.id === "openai-ok" ? "openai" : "xai",
        secretId: where.id === "openai-ok" ? "secret-ok" : "secret-broken",
      }),
    ) as unknown as MediaSourceDeps["prisma"]["userModelCredential"]["findFirst"];
    fallbackChain.prisma.secret.findFirst = vi.fn(
      async ({ where }: { where: { id?: string } }) => ({
        id: where.id ?? "secret-broken",
        ciphertext: where.id === "secret-ok" ? "ok" : "broken",
      }),
    ) as unknown as MediaSourceDeps["prisma"]["secret"]["findFirst"];
    fallbackChain.secretStore.load = vi.fn(async (ciphertext: string) =>
      ciphertext === "ok"
        ? serializeModelSecret({ kind: "api_key", key: "fake-key" })
        : serializeModelSecret({ kind: "oauth", reconnectRequired: true }),
    );
    expect(
      await settle(
        (
          await resolveRunMediaSources(fallbackChain, scope, {
            credentialId: "anthropic-cred",
            provider: "anthropic",
          })
        ).image,
      ),
    ).toEqual({
      record: { kind: "connection", connectionId: "openai-ok", model: "gpt-image-1-mini" },
      provider: "openai",
    });
  });

  it("keeps rejecting OAuth credentials for providers whose media does not support OAuth", async () => {
    const openaiOAuth = deps({ id: "connection", provider: "openai" });
    openaiOAuth.secretStore.load = async () =>
      serializeModelSecret({
        kind: "oauth",
        credential: {
          type: "oauth",
          access: "some-oauth-token",
          refresh: "some-refresh-token",
          expires: Date.now() + 3_600_000,
        },
      });
    const sources = await resolveRunMediaSources(openaiOAuth, scope);
    expect(await settle(sources.image)).toEqual({ record: { kind: "hosted" }, provider: "fake" });
  });

  it("rebuilds a saved job's provider from its connection, and none once it is gone", async () => {
    const source = { kind: "connection" as const, connectionId: "connection", model: "m" };
    const live = deps({ id: "connection", provider: "openai" });
    expect((await mediaVideoProviderForSource(live, "owner", source))?.id).toBe("openai");
    expect(await mediaVideoProviderForSource(deps(null), "owner", source)).toBeUndefined();
  });
});
