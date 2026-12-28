import { ORPCError } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { PiOAuthConnected, PiOAuthPersist } from "@rakazo/adapters";
import * as adapters from "@rakazo/adapters";
import { ModelSignInError } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { MODEL_KEY_FORMAT_ERROR } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { accountPreferencesChangesScope } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { accountDeletionHooks } from "../auth/session-hooks.js";
import type { RouterDeps } from "../router.js";
import type { RouterHandler } from "../router-test-support.js";
import { appHandler, handle, mainRole, withModelRoles } from "../router-test-support.js";

import * as credentials from "./model-credentials.js";

const profileProvider = "antigravity-cli";
const retiredProfile = "00000000-0000-4000-8000-000000000002";

describe("model credential persistence", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;

  function persistDeps(options?: {
    envDefaultModel?: string;
    deploymentModelConfigured?: boolean;
  }) {
    const upsert = vi.fn(async (_args: unknown) => ({ id: "preference" }));
    const finish = vi.fn();
    const publishSpaceChange = vi.fn(async () => undefined);
    // Connect loads any previous credential on the root client before the write transaction.
    const userModelCredential = {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockImplementation(async ({ data }: { data: { provider: string } }) => ({
        id: "cred-1",
        userId: actor.userId,
        provider: data.provider,
        label: data.provider,
        secretId: "secret-1",
        supportsImages: false,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      })),
    };
    const userModelPreference = {
      findFirst: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      upsert,
    };
    const tx = {
      userModelCredential,
      secret: { create: vi.fn().mockResolvedValue({}) },
      userModelPreference,
    };
    const deps = {
      prisma: {
        userModelCredential,
        userModelPreference,
        deploymentSettings: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
      },
      secrets: {
        put: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "cipher" }),
      },
      oauthLogins: {
        finish,
      },
      events: { publishSpaceChange },
      env: {
        defaultProvider: "openrouter",
        defaultModel: options?.envDefaultModel ?? "openai/gpt-5.6-luna",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
        agentRuntime: "pi",
        deploymentModelConfigured: options?.deploymentModelConfigured ?? false,
      },
    } as unknown as RouterDeps;
    return { tx, upsert, finish, publishSpaceChange, deps, handler: appHandler(deps) };
  }

  /** A sign-in whose provider exchange returned `login`: begin hands over the save, and
   *  finish returns what it saved. */
  async function finishSignIn(
    { deps, finish, handler }: ReturnType<typeof persistDeps>,
    login: Omit<PiOAuthConnected, "signal">,
  ) {
    let persist: PiOAuthPersist<unknown> | undefined;
    Object.assign(deps.oauthLogins, {
      begin: vi.fn(async (input: { persist: PiOAuthPersist<unknown> }) => {
        persist = input.persist;
        return {
          loginId: "login-1",
          provider: login.provider,
          mode: "device-code" as const,
          userCode: "CODE",
          verificationUri: "https://auth.example.com/device",
          expiresInSeconds: 60,
        };
      }),
    });
    await call(handler, "models/beginOAuth", { provider: login.provider });
    const value = await persist?.({ ...login, signal: new AbortController().signal });
    finish.mockResolvedValue({ status: "connected", value, provider: login.provider });
    return call(handler, "models/finishOAuth", { loginId: "login-1" });
  }

  async function call(
    handler: RouterHandler,
    path: string,
    body: unknown,
    as: Actor = actor,
  ): Promise<Response> {
    const response = await handle(
      handler,
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor: as } },
    );
    return response;
  }

  it.skipIf(process.platform !== "linux")(
    "lets an older client explicitly select a model still offered by a second profile",
    async () => {
      const { deps, handler, tx, upsert } = persistDeps();
      const connection = (id: string) => ({
        id,
        provider: profileProvider,
        userId: actor.userId,
        label: id,
        secretId: id,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      });
      const people = vi.fn(async () => 1);
      Object.assign(deps.prisma, { user: { count: people } });
      const hostEligible = vi.fn(() => true);
      Object.assign(deps, { personalCli: { hostEligible } });
      const stale = connection("stale");
      const offered = connection("offered");
      tx.userModelCredential.findMany.mockResolvedValue([stale, connection("host"), offered]);
      Object.assign(tx.userModelPreference, {
        findMany: async () => [{ credential: stale, modelId: "one", updatedAt: new Date(0) }],
      });
      const secret = {
        findFirst: async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          ciphertext: where.id,
        }),
      };
      Object.assign(tx, {
        secret,
        $queryRaw: async () => [],
        routine: { findMany: async () => [] },
        spacePolicy: { findUnique: async () => null },
      });
      Object.assign(deps.prisma, { secret });
      Object.assign(deps.secrets, {
        load: async (id: string) =>
          JSON.stringify({
            kind: "cli",
            profileId:
              id === "host"
                ? undefined
                : id === stale.id
                  ? retiredProfile
                  : "00000000-0000-4000-8000-000000000003",
            enabledModelIds: [id === stale.id ? "two" : "one"],
          }),
      });
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/unused");
      try {
        const response = await call(handler, "models/setDefault", {
          provider: profileProvider,
          modelId: "one",
        });
        expect(response.status).toBe(200);
        expect(upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            create: expect.objectContaining({ credentialId: offered.id, modelId: "one" }),
          }),
        );
        tx.userModelCredential.findMany.mockResolvedValue([stale, connection("host")]);
        const missing = await call(handler, "models/setDefault", {
          provider: profileProvider,
          modelId: "one",
        });
        expect(missing.status).toBe(400);
        expect(upsert).toHaveBeenCalledTimes(1);
        // A mounted volume alone does not turn the only login into a personal profile.
        tx.userModelCredential.findMany.mockResolvedValue([connection("host")]);
        Object.assign(tx.userModelPreference, { findMany: async () => [] });
        const selectHost = () =>
          call(handler, "models/setDefault", { provider: profileProvider, modelId: "one" });
        expect((await selectHost()).status).toBe(200);
        expect(upsert).toHaveBeenLastCalledWith(
          expect.objectContaining({
            create: expect.objectContaining({ credentialId: "host", modelId: "one" }),
          }),
        );
        people.mockResolvedValue(2);
        expect((await selectHost()).status).toBe(400);
        people.mockResolvedValue(1);
        hostEligible.mockReturnValue(false);
        expect((await selectHost()).status).toBe(400);
        expect(upsert).toHaveBeenCalledTimes(2);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("explains an empty host catalog when verifying the CLI connection", async () => {
    const { deps, handler } = persistDeps();
    Object.assign(deps.prisma, { user: { count: async () => 1 } });
    const probe = vi.fn(async () => ({ models: [] }));
    Object.assign(deps, { personalCli: { hostEligible: () => true, probe } });
    const response = await call(handler, "models/probeCli", { provider: profileProvider });
    expect(probe).toHaveBeenCalledOnce();
    expect(response.status).toBe(400);
    expect((await response.json()).json).toMatchObject({ code: "BAD_REQUEST" });
  });

  it("claims a recoverable profile and records the outcome inside the credential transaction", async () => {
    const { deps, tx } = persistDeps();
    const cancelIn = vi.fn();
    const discard = vi.fn();
    Object.assign(deps.secrets, { delete: discard });
    Object.assign(deps.prisma, { secret: { count: async () => 1 } });
    const invalidate = vi.fn(() => {
      throw new Error("cache unavailable");
    });
    Object.assign(deps, { jobs: { cancelIn }, providerCatalog: { invalidate } });
    const complete = vi.fn();
    const saved = await credentials.persistModelCredential(
      deps,
      actor,
      {
        provider: profileProvider,
        credentialId: null,
        makeDefault: false,
        modelId: "one",
        plaintext: JSON.stringify({
          kind: "cli",
          profileId: retiredProfile,
          enabledModelIds: ["one"],
        }),
        claimCliProfileId: retiredProfile,
        completeCliSignIn: complete,
      },
      {} as never,
    );
    expect(invalidate).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledWith(tx, saved);
    expect(cancelIn).toHaveBeenCalledWith(tx, expect.any(String));
    expect(discard).not.toHaveBeenCalled();
    expect(deps.secrets.put).toHaveBeenCalledWith(expect.any(String), expect.anything(), {
      recordId: `cli-profile-${retiredProfile}`,
    });
  });

  it.skipIf(process.platform !== "linux")(
    "protects a webhook's host connection during a same-model personal reconnect",
    async () => {
      const { deps, tx } = persistDeps();
      const host = {
        id: "host",
        secretId: "host-key",
        userId: actor.userId,
        provider: profileProvider,
        label: "fixture",
      };
      const update = vi.fn().mockResolvedValue(host);
      const findFirst = vi
        .fn()
        .mockImplementation(async ({ where }) =>
          where.AND?.OR?.some(
            (choice: { modelProvider?: string }) => choice.modelProvider === profileProvider,
          )
            ? { id: "active" }
            : null,
        );
      Object.assign(deps, { jobs: { cancelIn: vi.fn() } });
      Object.assign(deps.prisma, {
        bot: { findMany: async () => [] },
        routine: { findMany: async () => [] },
      });
      Object.assign(tx, {
        $queryRaw: vi.fn().mockResolvedValue([]),
        routine: { findFirst, findMany: async () => [] },
        bot: { findMany: async () => [] },
        userVoiceCredential: { count: async () => 0 },
      });
      Object.assign(tx.userModelCredential, {
        findFirst: async () => host,
        update,
        count: async () => 0,
      });
      Object.assign(tx.secret, {
        findFirst: async () => ({ ciphertext: "snapshot" }),
        create: async () => ({ id: "new" }),
        deleteMany: vi.fn(),
      });
      const save = (credentialId: string | null = host.id) =>
        credentials.persistModelCredential(
          deps,
          actor,
          {
            provider: profileProvider,
            credentialId,
            modelId: "one",
            makeDefault: false,
            expectedSecret: credentialId
              ? { id: host.secretId, ciphertext: "snapshot" }
              : undefined,
            plaintext: JSON.stringify({
              kind: "cli",
              profileId: retiredProfile,
              enabledModelIds: ["one"],
            }),
            claimCliProfileId: retiredProfile,
          },
          {} as never,
        );
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        await expect(save()).rejects.toMatchObject({ code: "BAD_REQUEST" });
        // Adding a separate login can also take over an unpinned routine on the same provider.
        await expect(save(null)).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(tx.userModelCredential.create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              active: true,
              userId: actor.userId,
              bot: { archivedAt: null },
              OR: expect.arrayContaining([
                { subscriptions: { array_contains: [{ kind: "webhook" }] } },
              ]),
              AND: {
                OR: expect.arrayContaining([
                  { modelProvider: null, bot: { modelCredentialId: host.id } },
                  { modelProvider: profileProvider },
                ]),
              },
              space: expect.objectContaining({ memberships: { some: { userId: actor.userId } } }),
            }),
          }),
        );
        findFirst.mockResolvedValueOnce(null);
        await expect(save()).resolves.toMatchObject({ id: host.id });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([false, true])(
    "reads a fallback profile outside reconnect retries (rotated %s)",
    async (rotated) => {
      const { deps, tx } = persistDeps();
      const login = {
        id: "login",
        provider: profileProvider,
        userId: actor.userId,
        secretId: "current",
        label: "fixture",
        createdAt: new Date(0),
        updatedAt: new Date(0),
      };
      const other = { ...login, id: "other", secretId: "other-secret" };
      const empty = { findMany: async () => [] };
      const bot = {
        findMany: async () => [
          { name: "Shared", spaceId: actor.spaceId, modelId: "old", modelCredentialId: null },
        ],
      };
      const findFirst = async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        ciphertext: where.id,
      });
      const update = vi.fn().mockResolvedValue(login);
      Object.assign(tx.userModelCredential, {
        findMany: async () => [login, other],
        findFirst: async () => login,
        update,
        count: async () => 0,
      });
      Object.assign(tx.userModelPreference, empty);
      Object.assign(deps.prisma, { bot, routine: empty, secret: { findFirst } });
      Object.assign(tx, {
        bot,
        routine: empty,
        $queryRaw: vi.fn().mockResolvedValue([]),
        userVoiceCredential: { count: async () => 0 },
      });
      Object.assign(tx.secret, {
        findFirst,
        create: async () => ({ id: "new" }),
        deleteMany: vi.fn(),
      });
      let inTransaction = false;
      let attempts = 0;
      const reads: boolean[] = [];
      const load = vi.fn(async () => {
        reads.push(inTransaction);
        return JSON.stringify({ kind: "cli", profileId: "fallback", enabledModelIds: ["old"] });
      });
      Object.assign(deps.secrets, { load });
      Object.assign(deps, { jobs: { cancelIn: vi.fn(), enqueueIn: vi.fn() } });
      Object.assign(deps.prisma, {
        $transaction: async (write: (client: typeof tx) => Promise<unknown>) => {
          attempts++;
          inTransaction = true;
          try {
            if (rotated && attempts === 2)
              Object.assign(tx.secret, {
                findFirst: async (query: Parameters<typeof findFirst>[0]) =>
                  query.where.id === other.secretId
                    ? { id: other.secretId, ciphertext: "changed" }
                    : findFirst(query),
              });
            const value = await write(withModelRoles(tx));
            if (attempts === 1) throw Object.assign(new Error("retry"), { code: "P2034" });
            return value;
          } finally {
            inTransaction = false;
          }
        },
      });
      const save = credentials.persistModelCredential(
        deps,
        actor,
        {
          provider: profileProvider,
          credentialId: login.id,
          modelId: "new",
          makeDefault: false,
          expectedSecret: { id: login.secretId, ciphertext: login.secretId },
          plaintext: JSON.stringify({
            kind: "cli",
            profileId: "replacement",
            enabledModelIds: ["new"],
          }),
          claimCliProfileId: "replacement",
          retireCliProfileId: retiredProfile,
        },
        {} as never,
      );
      if (rotated) await expect(save).rejects.toMatchObject({ code: "CONFLICT" });
      else await expect(save).resolves.toMatchObject({ id: login.id });
      expect(attempts).toBe(2);
      expect(reads).toEqual([false]);
      expect(update).toHaveBeenCalledTimes(rotated ? 1 : 2);
    },
  );

  it.each(["before", "during"])(
    "discards the new catalog when a shared bot is pinned %s the replacement transaction",
    async (timing) => {
      const { deps, tx } = persistDeps();
      const login = {
        id: "login",
        provider: profileProvider,
        secretId: "previous",
        userId: actor.userId,
        label: "fixture",
      };
      const update = vi.fn().mockResolvedValue(login);
      const empty = { findMany: async () => [] };
      const pinned = {
        findMany: async () => [
          { name: "Shared", spaceId: actor.spaceId, modelId: "old", modelCredentialId: login.id },
        ],
      };
      const unheld = { count: async () => 0 };
      Object.assign(deps.prisma, {
        bot: timing === "before" ? pinned : empty,
        routine: empty,
        secret: unheld,
        botSecret: unheld,
        vaultCredential: unheld,
        integrationProviderConfig: unheld,
      });
      const discard = vi.fn();
      Object.assign(deps.secrets, { delete: discard });
      Object.assign(deps, { jobs: { cancelIn: vi.fn(), enqueueIn: vi.fn() } });
      Object.assign(tx, {
        $queryRaw: vi.fn().mockResolvedValue([]),
        bot: pinned,
        routine: empty,
        userVoiceCredential: { count: async () => 0 },
      });
      Object.assign(tx.userModelCredential, {
        findFirst: async () => login,
        update,
        count: async () => 0,
      });
      Object.assign(tx.secret, {
        findFirst: async () => ({ ciphertext: "snapshot" }),
        create: async () => ({ id: "new" }),
        deleteMany: vi.fn(),
      });
      await expect(
        credentials.persistModelCredential(
          deps,
          actor,
          {
            provider: profileProvider,
            credentialId: login.id,
            modelId: "new",
            makeDefault: false,
            expectedSecret: { id: login.secretId, ciphertext: "snapshot" },
            plaintext: JSON.stringify({
              kind: "cli",
              profileId: "replacement",
              enabledModelIds: ["new"],
            }),
            claimCliProfileId: "replacement",
            retireCliProfileId: retiredProfile,
          },
          {} as never,
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(update).not.toHaveBeenCalled();
      expect(deps.jobs.enqueueIn).not.toHaveBeenCalled();
      expect(deps.prisma.$transaction).toHaveBeenCalledTimes(timing === "before" ? 0 : 1);
      expect(discard).toHaveBeenCalledExactlyOnceWith(
        "cipher",
        expect.objectContaining({ recordId: "secret-1" }),
      );
    },
  );

  it("keeps the current login identity when selecting another offered CLI model", async () => {
    const { deps, upsert, tx } = persistDeps();
    const existing = {
      id: "connection",
      provider: profileProvider,
      userId: actor.userId,
      label: "fixture",
      secretId: "original",
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    vi.mocked(deps.prisma.userModelCredential.findFirst).mockResolvedValue(existing as never);
    const update = vi.fn().mockResolvedValue(existing);
    Object.assign(deps.prisma.userModelCredential, { update });
    const findFirst = vi.fn().mockResolvedValue({ ciphertext: "same" });
    Object.assign(tx.secret, { findFirst });
    await credentials.persistModelCredential(
      deps,
      actor,
      {
        provider: profileProvider,
        credentialId: existing.id,
        expectedSecret: { id: existing.secretId, ciphertext: "same" },
        plaintext: JSON.stringify({
          kind: "cli",
          profileId: retiredProfile,
          enabledModelIds: ["one", "two"],
        }),
        modelId: "two",
        makeDefault: false,
      },
      {} as never,
    );
    expect(deps.secrets.put).not.toHaveBeenCalled();
    expect(tx.secret.create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: existing.id },
      data: { secretId: existing.secretId },
    });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ modelId: "two" }) }),
    );
    expect(findFirst).toHaveBeenCalled();

    const replacement = "00000000-0000-4000-8000-000000000003";
    await credentials.prepareModelCredential(
      deps,
      actor,
      {
        provider: profileProvider,
        credentialId: existing.id,
        expectedSecret: { id: existing.secretId, ciphertext: "same" },
        plaintext: JSON.stringify({
          kind: "cli",
          profileId: replacement,
          enabledModelIds: ["two"],
        }),
        claimCliProfileId: replacement,
        modelId: "two",
      },
      {} as never,
    );
    expect(deps.secrets.put).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform !== "linux").each(["refused", "saved", "superseded", "conflict"])(
    "discards only an uncommitted personal sign-in (%s)",
    async (outcome) => {
      const provider = profileProvider;
      const { deps, tx, handler, publishSpaceChange } = persistDeps();
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      const discard = vi.fn(async () => undefined);
      const login = vi.spyOn(adapters, "signInOwnerCli").mockResolvedValue({
        profileId: "00000000-0000-4000-8000-000000000001",
        models: [{ id: "model", label: "Fixture", thinkingLevels: ["low", "high"] }],
        claim: vi.fn(),
        verifyProfile: vi.fn(),
        discard,
      });
      const message =
        outcome === "conflict"
          ? "Connection changed"
          : "Pick a model that the active trigger can use.";
      const persist = vi.spyOn(credentials, "persistModelCredential");
      const credentialId = outcome === "superseded" ? "cred-1" : null;
      if (credentialId) {
        const target = { id: credentialId, provider, userId: actor.userId };
        tx.userModelCredential.findFirst
          .mockResolvedValueOnce({ ...target, secretId: "original" })
          .mockResolvedValue({ ...target, secretId: "newer-login" });
        Object.assign(deps.prisma, { secret: { findFirst: async () => null } });
        Object.assign(tx.userModelPreference, { findUnique: async () => null });
        persist.mockRejectedValue(new Error("stale login reached persistence"));
      } else if (outcome === "conflict")
        persist.mockRejectedValue(new ORPCError("CONFLICT", { message }));
      else if (outcome === "refused")
        persist.mockRejectedValue(new ClientError("BAD_REQUEST", message));
      else {
        Object.assign(deps, { jobs: { cancelIn: vi.fn() } });
        Object.assign(tx, {
          $queryRaw: async () => [],
          routine: { findFirst: async () => null, findMany: async () => [] },
        });
        publishSpaceChange.mockImplementationOnce(() => {
          throw new Error("offline");
        });
      }
      try {
        const begin = vi.fn().mockResolvedValue({
          loginId: "login",
          provider,
          mode: "auth-url",
          url: "https://example.test",
          expiresInSeconds: 60,
        });
        Object.assign(deps.oauthLogins, { begin });
        await call(handler, "models/beginOAuth", {
          provider,
          credentialId,
          makeDefault: outcome === "refused" || outcome === "saved",
          thinkingLevel: "high",
        });
        const save = await begin.mock.calls[0]![0].cliLogin(vi.fn(), new AbortController().signal);
        if (outcome === "superseded") {
          await expect(save()).rejects.toBeInstanceOf(ModelSignInError);
          expect(persist).not.toHaveBeenCalled();
          expect(discard).toHaveBeenCalledOnce();
          expect(publishSpaceChange).not.toHaveBeenCalled();
        } else if (outcome === "refused" || outcome === "conflict") {
          await expect(save()).rejects.toEqual(new ModelSignInError(message));
          expect(discard).toHaveBeenCalledOnce();
        } else {
          const complete = vi.fn();
          const saved = await save(complete);
          expect(tx.userModelPreference.upsert).toHaveBeenCalledWith(
            expect.objectContaining({ update: { modelId: "model", thinkingLevel: "high" } }),
          );
          expect(adapters.parseModelSecret(persist.mock.calls[0]![2].plaintext)).toMatchObject({
            modelThinkingLevels: { model: ["low", "high"] },
          });
          expect(complete).toHaveBeenCalledWith(expect.anything(), saved);
          expect(publishSpaceChange).toHaveBeenCalledOnce();
          expect(discard).not.toHaveBeenCalled();
        }
      } finally {
        persist.mockRestore();
        login.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  const privateConnect = {
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    modelId: "local-model",
  };

  it("refuses to save a private model endpoint for a user who is not the deployment owner", async () => {
    const { deps, handler } = persistDeps();
    const response = await call(handler, "models/connect", privateConnect, {
      ...actor,
      isDeploymentOwner: false,
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      json: { message: adapters.PRIVATE_MODEL_ENDPOINT_MESSAGE },
    });
    expect(deps.secrets.put).not.toHaveBeenCalled();
  });

  it.each([
    { isDeploymentOwner: true, mcpAllowPrivateEndpoint: true },
    { isDeploymentOwner: false, mcpAllowPrivateEndpoint: true },
  ])("lets a private model endpoint through for %j", async (who) => {
    const { deps, handler } = persistDeps();
    Object.assign(deps.env, { mcpAllowPrivateEndpoint: who.mcpAllowPrivateEndpoint });
    const build = vi.spyOn(adapters, "buildModelConnectPlaintext").mockImplementation(() => {
      throw new Error("stop after validation");
    });
    try {
      await call(handler, "models/connect", privateConnect, {
        ...actor,
        isDeploymentOwner: who.isDeploymentOwner,
      });
      expect(build).toHaveBeenCalledWith(
        expect.objectContaining({ baseUrl: privateConnect.baseUrl }),
        undefined,
        expect.objectContaining({ allowPrivateEndpoint: true }),
      );
    } finally {
      build.mockRestore();
    }
  });

  it("refuses zero data retention for a provider that cannot enforce it, and stores nothing", async () => {
    const { deps, handler } = persistDeps();
    const response = await call(handler, "models/connect", {
      provider: "anthropic",
      apiKey: "fake-long-enough-key",
      modelId: "claude-sonnet-4-5",
      zeroDataRetention: true,
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      json: {
        code: "DATA_RETENTION_UNSUPPORTED",
        message: expect.stringContaining("cannot restrict data retention"),
      },
    });
    expect(deps.secrets.put).not.toHaveBeenCalled();
  });

  it("hands the zero data retention choice to the connection builder", async () => {
    const { handler } = persistDeps();
    const build = vi.spyOn(adapters, "buildModelConnectPlaintext").mockImplementation(() => {
      throw new Error("stop after validation");
    });
    try {
      for (const zeroDataRetention of [true, false]) {
        await call(handler, "models/connect", {
          provider: "openrouter",
          apiKey: "fake-long-enough-key",
          modelId: "example/model",
          zeroDataRetention,
        });
        expect(build).toHaveBeenLastCalledWith(
          expect.objectContaining({ zeroDataRetention }),
          undefined,
          expect.anything(),
        );
      }
    } finally {
      build.mockRestore();
    }
  });

  it("does not persist a stringified null model id from subscription sign-in", async () => {
    const setup = persistDeps();
    const { upsert } = setup;
    const response = await finishSignIn(setup, {
      provider: "anthropic",
      modelId: "null",
      label: "Anthropic",
      credential: {
        type: "oauth",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 60_000,
      },
    });
    expect(response.status).toBe(200);
    const persisted = upsert.mock.calls[0]?.[0] as {
      create: { modelId: string | null };
      update: { modelId: string | null };
    };
    expect(persisted.create.modelId).not.toBe("null");
    expect(persisted.create.modelId).toBeTruthy();
    expect(persisted.update.modelId).toBe(persisted.create.modelId);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        provider: "anthropic",
        modelId: persisted.create.modelId,
      }),
    });
  });

  it("tells the member's apps when a subscription sign-in saves", async () => {
    const setup = persistDeps();
    await finishSignIn(setup, {
      provider: "anthropic",
      label: "Anthropic",
      credential: {
        type: "oauth",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 60_000,
      },
    });
    expect(setup.publishSpaceChange).toHaveBeenCalledWith(
      accountPreferencesChangesScope(actor.userId),
      "preferences",
    );
  });

  it("refuses a ChatGPT sign-in with ModelSignInError when the account has no Codex models", async () => {
    const setup = persistDeps();
    setup.deps.codexCatalog = {
      read: vi.fn(async () => []),
      probe: vi.fn(async () => ({ status: "ok" as const, models: [] })),
    };
    setup.handler = appHandler(setup.deps);
    await expect(
      finishSignIn(setup, {
        provider: "openai-codex",
        label: "ChatGPT",
        credential: {
          type: "oauth",
          access: "access-token",
          refresh: "refresh-token",
          expires: Date.now() + 60_000,
          accountId: "acct-free-1",
        },
      }),
    ).rejects.toThrow(ModelSignInError);
    expect(setup.deps.secrets.put).not.toHaveBeenCalled();
  });

  it("updates a saved legacy Azure credential when replacing its key", async () => {
    const { deps, handler } = persistDeps();
    const existing = {
      id: "cred-azure",
      userId: actor.userId,
      provider: "azure-openai-responses",
      label: "Azure",
      secretId: "old-secret",
    };
    const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      ...existing,
      ...data,
    }));
    const findFirst = vi.fn(
      async ({ where }: { where: { provider: string | { in: string[] } } }) => {
        const provider = where.provider;
        return provider === existing.provider ||
          (typeof provider !== "string" && provider.in.includes(existing.provider))
          ? existing
          : null;
      },
    );
    Object.assign(deps.prisma.userModelCredential, {
      findFirst,
      update,
      count: vi.fn().mockResolvedValue(0),
    });
    // The fixture shares this client with the write transaction.
    const transaction = deps.prisma.$transaction as unknown as ReturnType<typeof vi.fn>;
    transaction.mockImplementation(async (fn) =>
      fn(
        withModelRoles({
          userModelCredential: deps.prisma.userModelCredential,
          userVoiceCredential: { count: vi.fn().mockResolvedValue(0) },
          userModelPreference: deps.prisma.userModelPreference,
          secret: {
            findFirst: vi.fn().mockResolvedValue(null),
            create: vi.fn().mockResolvedValue({ id: "new-secret" }),
            deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
          },
        }),
      ),
    );
    Object.assign(deps.prisma, {
      secret: { findFirst: vi.fn().mockResolvedValue(null) },
    });

    const response = await call(handler, "models/connect", {
      provider: "azure",
      apiKey: "fake-replacement-key",
      modelId: "gpt-4o",
    });

    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith({
      where: { id: existing.id },
      // An older app's connect replaces the provider's connection and keeps its name.
      data: { secretId: "new-secret" },
    });
    expect(deps.prisma.userModelCredential.create).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      json: { id: existing.id, provider: "azure" },
    });
  });

  it("keeps another connection as the space default when makeDefault is false", async () => {
    const { upsert, deps, handler } = persistDeps();
    const preferences = deps.prisma.userModelPreference as unknown as {
      findFirst: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
    };
    // Another connection runs the main model.
    await (
      deps.prisma.userModelRoleChoice as unknown as {
        createMany: (args: { data: unknown[] }) => Promise<unknown>;
      }
    ).createMany({
      data: [mainRole({ userId: actor.userId }, "other-provider", "other-model")],
    });

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "fallback-model",
      makeDefault: false,
    });

    expect(response.status).toBe(200);
    expect(preferences.updateMany).not.toHaveBeenCalled();
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { modelId: "fallback-model", thinkingLevel: null },
      }),
    );
    await expect(response.json()).resolves.toMatchObject({ json: { isDefault: false } });
  });

  it("keeps a working deployment model when a fallback connection is added", async () => {
    const { upsert, handler } = persistDeps({ deploymentModelConfigured: true });

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "fallback-model",
      makeDefault: false,
    });

    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ modelId: "fallback-model" }) }),
    );
    await expect(response.json()).resolves.toMatchObject({ json: { isDefault: false } });
  });

  it("leaves the main model's choice alone when its own connection is saved for another role", async () => {
    const { upsert, handler } = persistDeps({ deploymentModelConfigured: true });
    // This connection already runs chat.
    const chat = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "chat-model",
      makeDefault: true,
    });
    expect(chat.status).toBe(200);
    upsert.mockClear();

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "approval-model",
      makeDefault: false,
    });

    expect(response.status).toBe(200);
    expect(upsert).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ json: { isDefault: true } });
  });

  it("changes no model role for a first connection when makeDefault is false", async () => {
    const { upsert, deps, handler } = persistDeps();

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "only-model",
      makeDefault: false,
    });

    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ modelId: "only-model" }) }),
    );
    const roles = deps.prisma.userModelRoleChoice as unknown as {
      createMany: ReturnType<typeof vi.fn>;
    };
    expect(roles.createMany).not.toHaveBeenCalled();
  });

  it("still makes a first connection the main model when makeDefault is omitted", async () => {
    const { deps, handler } = persistDeps();

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "only-model",
    });

    expect(response.status).toBe(200);
    const roles = deps.prisma.userModelRoleChoice as unknown as {
      createMany: ReturnType<typeof vi.fn>;
    };
    expect(roles.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ role: "main", modelId: "only-model" })],
    });
  });

  it("makes the connection's model the main model when asked, through the role table", async () => {
    const { upsert, deps, handler } = persistDeps();

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "only-model",
      makeDefault: true,
    });

    expect(response.status).toBe(200);
    const roles = deps.prisma.userModelRoleChoice as unknown as {
      createMany: ReturnType<typeof vi.fn>;
    };
    expect(roles.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          role: "main",
          position: 0,
          provider: "test-provider",
          modelId: "only-model",
        }),
      ],
    });
    // The connection's own model is the one it connected with.
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { modelId: "only-model", thinkingLevel: null } }),
    );
    await expect(response.json()).resolves.toMatchObject({ json: { isDefault: true } });
  });

  it("does not persist a missing model id as the string null", async () => {
    const { upsert, handler } = persistDeps({ envDefaultModel: "null" });

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: undefined,
    });
    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ modelId: null }),
        update: expect.objectContaining({ modelId: null }),
      }),
    );
  });

  it("saves what a compatible server's model list says about the enabled models", async () => {
    const { deps, handler } = persistDeps();
    const transport = vi.fn<typeof fetch>(async () =>
      Response.json({
        data: [
          {
            id: "fixture-model",
            max_input_tokens: 200_000,
            max_tokens: 32_000,
            capabilities: { image_input: { supported: false }, thinking: { supported: true } },
          },
          { id: "other-model", max_input_tokens: 100_000 },
        ],
      }),
    );
    Object.assign(deps, { modelConnectionFetch: transport });
    const response = await call(handler, "models/connect", {
      provider: "openai-compatible",
      baseUrl: "https://api.concentrate.ai/v1",
      apiKey: "fake-fixture-key",
      modelId: "fixture-model",
    });
    expect(response.status).toBe(200);
    const plaintext = vi.mocked(deps.secrets.put).mock.calls[0]?.[0] as string;
    expect(adapters.parseModelSecret(plaintext)).toMatchObject({
      listedModels: {
        "fixture-model": {
          contextWindow: 200_000,
          maxTokens: 32_000,
          images: false,
          reasoning: true,
        },
      },
    });
    expect(adapters.parseModelSecret(plaintext)).not.toHaveProperty("listedModels.other-model");
  });

  it.each([401, 403, 503])(
    "rejects an unverified compatible Ollama connection (%i) before saving",
    async (status) => {
      const { deps, handler } = persistDeps();
      const transport = vi.fn<typeof fetch>(async () => new Response(null, { status }));
      Object.assign(deps, { modelConnectionFetch: transport });
      const response = await call(handler, "models/connect", {
        provider: "openai-compatible",
        baseUrl: "https://ollama.com/v1",
        apiKey: "fake-fixture-key",
        modelId: "fixture-model",
      });
      expect(response.status).toBe(400);
      expect(String(transport.mock.calls[0]?.[0])).toBe("https://ollama.com/api/balance");
      expect(deps.secrets.put).not.toHaveBeenCalled();
      expect(deps.prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it.each([
    ...["openrouter", "google", "deepseek"].flatMap((provider) =>
      [401, 403].map((status) => ({ provider, status, reason: undefined })),
    ),
    { provider: "google", status: 401, reason: "ACCESS_TOKEN_TYPE_UNSUPPORTED" },
  ])(
    "rejects a refused $provider replacement ($status) without changing the saved connection",
    async ({ provider, status, reason }) => {
      const { upsert, deps, handler, publishSpaceChange } = persistDeps();
      const saved = {
        id: "credential-fixture",
        userId: actor.userId,
        provider,
        secretId: "secret-fixture",
      };
      vi.mocked(deps.prisma.userModelCredential.findFirst).mockResolvedValue(saved as never);
      Object.assign(deps.prisma, {
        secret: { findFirst: vi.fn().mockResolvedValue({ ciphertext: "fixture-ciphertext" }) },
      });
      Object.assign(deps.secrets, { load: vi.fn().mockResolvedValue("fixture-previous-key") });
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        reason
          ? Response.json(
              { error: { message: "private upstream details", details: [{ reason }] } },
              { status },
            )
          : new Response("private upstream details", { status }),
      );
      vi.stubGlobal("fetch", fetchImpl);
      try {
        const response = await call(handler, "models/connect", {
          provider,
          apiKey: reason ? "AQ.fixture-replacement-key" : "fixture-replacement-key",
        });
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          json: {
            code: "BAD_REQUEST",
            message: reason
              ? "Google API key authentication failed. Copy the full key from Google AI Studio, or create a new key there."
              : "API key was rejected by the provider.",
          },
        });
        expect(fetchImpl).toHaveBeenCalledOnce();
        expect(deps.secrets.put).not.toHaveBeenCalled();
        expect(deps.prisma.$transaction).not.toHaveBeenCalled();
        expect(upsert).not.toHaveBeenCalled();
        expect(publishSpaceChange).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    {
      provider: "openrouter",
      apiKey: "fixture-key",
      url: "https://openrouter.ai/api/v1/key",
      headers: { Authorization: "Bearer fixture-key" },
    },
    {
      provider: "deepseek",
      apiKey: "fixture-key",
      url: "https://api.deepseek.com/models",
      headers: { Authorization: "Bearer fixture-key" },
    },
    {
      provider: "google",
      apiKey: "AQ.fixture-key",
      url: "https://generativelanguage.googleapis.com/v1beta/models",
      headers: { "x-goog-api-key": "AQ.fixture-key" },
    },
  ])(
    "saves a $provider key only after its authentication check succeeds",
    async ({ provider, apiKey, url, headers }) => {
      const { deps, handler, publishSpaceChange } = persistDeps();
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: {} }));
      vi.stubGlobal("fetch", fetchImpl);
      try {
        const response = await call(handler, "models/connect", {
          provider,
          apiKey,
        });
        expect(response.status).toBe(200);
        expect(fetchImpl).toHaveBeenCalledWith(url, expect.objectContaining({ headers }));
        expect(deps.secrets.put).toHaveBeenCalledWith(
          apiKey,
          expect.objectContaining({ userId: actor.userId }),
        );
        expect(fetchImpl.mock.invocationCallOrder[0]).toBeLessThan(
          vi.mocked(deps.secrets.put).mock.invocationCallOrder[0]!,
        );
        expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
          accountPreferencesChangesScope(actor.userId),
          "preferences",
        );
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("does not signal other clients if saving the API key fails", async () => {
    const { deps, handler, publishSpaceChange } = persistDeps();
    vi.mocked(deps.prisma.$transaction).mockRejectedValue(new Error("fixture save failed"));
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json({ data: {} })),
    );
    try {
      const response = await call(handler, "models/connect", {
        provider: "google",
        apiKey: "fixture-key",
      });
      expect(response.status).toBe(500);
      expect(deps.prisma.$transaction).toHaveBeenCalledOnce();
      expect(publishSpaceChange).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns the saved API connection even if its refresh signal fails", async () => {
    const { handler, publishSpaceChange } = persistDeps();
    publishSpaceChange.mockRejectedValue(new Error("fixture signal failed"));
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json({ data: {} })),
    );
    try {
      const response = await call(handler, "models/connect", {
        provider: "google",
        apiKey: "fixture-key",
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ json: { id: "cred-1" } });
      expect(publishSpaceChange).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects an API key for ChatGPT-subscription Codex before persisting", async () => {
    const { upsert, deps, handler } = persistDeps();

    const response = await call(handler, "models/connect", {
      provider: "openai-codex",
      apiKey: "sk-test-key-123",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        code: "BAD_REQUEST",
        message: expect.stringContaining("ChatGPT subscription sign-in is required"),
      }),
    });
    expect(deps.secrets.put).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("still accepts an API key for other providers", async () => {
    const { deps, handler } = persistDeps();

    const response = await call(handler, "models/connect", {
      provider: "anthropic",
      apiKey: "sk-test-key-123",
    });

    expect(response.status).toBe(200);
    expect(deps.secrets.put).toHaveBeenCalledWith(
      "sk-test-key-123",
      expect.objectContaining({ userId: actor.userId }),
    );
  });

  it("checks the chosen model with the new key before saving it", async () => {
    const { deps, handler } = persistDeps();
    const check = vi.fn(async () => {
      throw new Error("Your model provider denied access to this model.");
    });
    Object.assign(deps, { modelConnectionCheck: check });

    const response = await call(handler, "models/connect", {
      provider: "groq",
      apiKey: "fixture-groq-key",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      json: { code: "BAD_REQUEST", message: "Your model provider denied access to this model." },
    });
    // No model chosen: the provider's recommended default is the one checked.
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "groq",
        id: "openai/gpt-oss-120b",
        apiKey: "fixture-groq-key",
      }),
      expect.any(Object),
    );
    expect(deps.secrets.put).not.toHaveBeenCalled();
  });

  it("refuses a pasted key that is not a header-safe token before checking it", async () => {
    const { deps, handler } = persistDeps();
    const check = vi.fn(async () => undefined);
    Object.assign(deps, { modelConnectionCheck: check });

    const response = await call(handler, "models/connect", {
      provider: "deepseek",
      apiKey: "sk-fixture-你好-key",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      json: { message: MODEL_KEY_FORMAT_ERROR },
    });
    expect(check).not.toHaveBeenCalled();
    expect(deps.secrets.put).not.toHaveBeenCalled();
  });

  it("adds another connection when the save names none, numbering its name", async () => {
    const { deps, handler } = persistDeps();
    const existing = {
      id: "cred-personal",
      userId: actor.userId,
      provider: "anthropic",
      label: "Anthropic",
      secretId: "secret-personal",
    };
    const credentials = deps.prisma.userModelCredential as unknown as Record<
      string,
      ReturnType<typeof vi.fn>
    >;
    credentials.findFirst!.mockResolvedValue(existing);
    credentials.findMany!.mockResolvedValue([{ label: "Anthropic" }]);
    credentials.update = vi.fn();

    const response = await call(handler, "models/connect", {
      provider: "anthropic",
      apiKey: "sk-test-key-123",
      label: "Anthropic",
      credentialId: null,
      makeDefault: false,
    });

    expect(response.status).toBe(200);
    expect(credentials.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ provider: "anthropic", label: "Anthropic 2" }),
    });
    expect(credentials.update).not.toHaveBeenCalled();
  });

  it("replaces only the connection a save names", async () => {
    const { deps, handler } = persistDeps();
    const work = {
      id: "cred-work",
      userId: actor.userId,
      provider: "anthropic",
      label: "Work",
      secretId: "secret-work",
    };
    const credentials = deps.prisma.userModelCredential as unknown as Record<
      string,
      ReturnType<typeof vi.fn>
    >;
    credentials.findFirst!.mockImplementation(async ({ where }: { where: { id?: string } }) =>
      where.id === work.id ? work : null,
    );
    credentials.update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      ...work,
      ...data,
    }));
    credentials.count = vi.fn().mockResolvedValue(0);
    Object.assign(deps.prisma, { secret: { findFirst: vi.fn().mockResolvedValue(null) } });
    const transaction = deps.prisma.$transaction as unknown as ReturnType<typeof vi.fn>;
    transaction.mockImplementation(async (fn) =>
      fn(
        withModelRoles({
          userModelCredential: credentials,
          userVoiceCredential: { count: vi.fn().mockResolvedValue(0) },
          userModelPreference: deps.prisma.userModelPreference,
          secret: {
            findFirst: vi.fn().mockResolvedValue(null),
            create: vi.fn().mockResolvedValue({ id: "new-secret" }),
            deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
          },
        }),
      ),
    );

    const response = await call(handler, "models/connect", {
      provider: "anthropic",
      apiKey: "sk-test-key-123",
      credentialId: work.id,
      makeDefault: false,
    });
    expect(response.status).toBe(200);
    expect(credentials.update).toHaveBeenCalledWith({
      where: { id: work.id },
      data: { secretId: "new-secret" },
    });
    expect(credentials.create).not.toHaveBeenCalled();

    const missing = await call(handler, "models/connect", {
      provider: "anthropic",
      apiKey: "sk-test-key-123",
      credentialId: "cred-removed",
    });
    expect(missing.status).toBe(404);
  });

  it("binds an older app's sign-in to the provider's newest connection when it begins", async () => {
    const { deps, handler } = persistDeps();
    const begin = vi.fn(async () => ({
      loginId: "login-1",
      provider: "openai-codex",
      mode: "auth-url" as const,
      verificationUri: "https://auth.example.com/authorize",
      expiresInSeconds: 60,
    }));
    Object.assign(deps.oauthLogins, { begin });
    const credentials = deps.prisma.userModelCredential as unknown as Record<
      string,
      ReturnType<typeof vi.fn>
    >;
    credentials.findFirst!.mockResolvedValue({
      id: "cred-newest",
      userId: actor.userId,
      provider: "openai-codex",
      label: "ChatGPT",
      secretId: "secret-newest",
    });

    expect((await call(handler, "models/beginOAuth", { provider: "openai-codex" })).status).toBe(
      200,
    );
    expect(begin).toHaveBeenLastCalledWith(
      expect.objectContaining({ credentialId: "cred-newest" }),
    );

    // A new account stays a new account.
    await call(handler, "models/beginOAuth", { provider: "openai-codex", credentialId: null });
    expect(begin).toHaveBeenLastCalledWith(expect.objectContaining({ credentialId: null }));
  });

  it("answers a provider sign-in outage as a retryable 503", async () => {
    const { deps, handler } = persistDeps();
    Object.assign(deps.oauthLogins, {
      begin: vi
        .fn()
        .mockRejectedValue(
          new Error('Device code request failed with status 503: {"error":{"code":503}}'),
        ),
    });
    const response = await call(handler, "models/beginOAuth", { provider: "openai-codex" });
    expect(response.status).toBe(503);
  });

  it("passes the app's reason for stopping a sign-in, and none from an older app", async () => {
    const { deps, handler } = persistDeps();
    const cancel = vi.fn().mockResolvedValue(undefined);
    Object.assign(deps.oauthLogins, { cancel });

    await call(handler, "models/cancelOAuth", { loginId: "login-1", reason: "left" });
    await call(handler, "models/cancelOAuth", { loginId: "login-2" });

    expect(cancel.mock.calls).toEqual([
      ["login-1", expect.objectContaining({ userId: actor.userId }), "left"],
      ["login-2", expect.objectContaining({ userId: actor.userId }), undefined],
    ]);
  });

  it("tells the user to restart a pasted-code sign-in that is gone", async () => {
    const { deps, handler } = persistDeps();
    const message = "Sign-in session not found. Start sign-in again.";
    Object.assign(deps.oauthLogins, {
      submit: vi.fn().mockRejectedValue(new ModelSignInError(message)),
    });
    const response = await call(handler, "models/submitOAuthCode", {
      loginId: "login-1",
      code: "pasted-code",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ json: { message } });
  });

  it("names a second subscription account by the email it signed in with", async () => {
    const setup = persistDeps();
    const { deps } = setup;
    const access = `fake.${Buffer.from(
      JSON.stringify({ "https://api.openai.com/profile": { email: "work@example.com" } }),
    ).toString("base64url")}.fake`;
    const response = await finishSignIn(setup, {
      provider: "openai-codex",
      credentialId: null,
      credential: { type: "oauth", access, refresh: "refresh-token", expires: Date.now() + 1 },
    });

    expect(response.status).toBe(200);
    expect(deps.prisma.userModelCredential.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ provider: "openai-codex", label: "work@example.com" }),
      }),
    );
  });

  it.each([
    ["github-copilot", "GitHub Copilot"],
    ["openai-codex", "OpenAI Codex"],
    ["anthropic", "Anthropic"],
  ])("labels a %s subscription sign-in with its own provider name", async (provider, label) => {
    const setup = persistDeps();
    const { deps } = setup;
    const response = await finishSignIn(setup, {
      provider,
      credential: {
        type: "oauth",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 60_000,
      },
    });

    expect(response.status).toBe(200);
    expect(deps.prisma.userModelCredential.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ provider, label }),
      }),
    );
  });
});

describe("model disconnect", () => {
  it("advances the same account cleanup job when removal fails after deletion", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const cancel = vi.fn();
    const hooks = accountDeletionHooks({
      spaceDeletion: { jobs: { enqueue, cancel } },
    } as unknown as Parameters<typeof accountDeletionHooks>[0]);
    // The root must be absolute. This exercises the failure without accessing a real profile.
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "unmounted-fixture");
    try {
      await hooks.afterDeleteUser("member");
      expect(cancel).not.toHaveBeenCalled();
      expect(enqueue).toHaveBeenCalledExactlyOnceWith({
        name: "cli.profile.cleanup",
        replaceKey: "cli.owner.cleanup:member",
        payload: { deletedUserId: "member" },
        availableAt: expect.any(Date),
      });
      expect(enqueue.mock.calls[0]![0].availableAt.getTime()).toBeLessThanOrEqual(Date.now());
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["fixture", `cli-profile-${retiredProfile}`])(
    "requires account cleanup with a disabled mount for %s",
    async (secretId) => {
      const enqueue = vi.fn().mockRejectedValue(new Error("queue unavailable"));
      const hooks = accountDeletionHooks({
        spaceDeletion: {
          jobs: { enqueue },
          prisma: {
            userModelCredential: {
              findMany: async () => [{ provider: profileProvider, secretId }],
            },
            secret: { findFirst: async () => ({ ciphertext: "fake" }) },
          },
          secrets: {
            load: async () => {
              if (secretId !== "fixture") throw new SecretStoreUnavailableError();
              return JSON.stringify({ kind: "cli", profileId: retiredProfile });
            },
          },
        },
      } as unknown as Parameters<typeof accountDeletionHooks>[0]);
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", undefined);
      try {
        await expect(hooks.beforeDeleteUser("member")).rejects.toThrow("queue unavailable");
        expect(enqueue).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "cli.profile.cleanup",
            payload: { deletedUserId: "member" },
          }),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  const actor = {
    spaceId: "space-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const connection = (id: string) => ({
    id,
    updatedAt: new Date(0),
    userId: actor.userId,
    provider: "openai-codex",
    label: id,
    secretId: `${id}-secret`,
  });

  it("revokes a viewer's login without clearing the bot's funding pin", async () => {
    const secretId = `cli-profile-${retiredProfile}`;
    const pin = {
      name: "Shared",
      modelCredentialId: "login",
      userId: "owner",
      access: "selected",
      members: [{ role: "user" }],
      space: { memberships: [{ role: "member" }] },
    };
    const enqueueIn = vi.fn();
    const update = vi.fn();
    const tx = {
      $queryRaw: vi.fn(async () => [{ bypass: null }]),
      bot: { findMany: async () => [pin] },
      userModelCredential: { update },
      secret: { findMany: async () => [{ id: secretId, ciphertext: "fixture" }] },
    } as unknown as Parameters<typeof credentials.prepareCliDisconnect>[1];
    const { retained } = await credentials.prepareCliDisconnect(
      { jobs: { enqueueIn } } as unknown as RouterDeps,
      tx,
      actor,
      profileProvider,
      [{ id: "login", secretId, updatedAt: new Date(0) }],
    );
    expect(retained.has("login")).toBe(true);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "login", userId: actor.userId, secretId },
        data: expect.objectContaining({ secretId: expect.not.stringMatching(/^cli-profile-/) }),
      }),
    );
    expect(enqueueIn).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        payload: { userId: actor.userId, provider: profileProvider, profileId: retiredProfile },
      }),
    );
  });

  it("checks pins and queues the owner's recorded profile during a secret outage", async () => {
    const secretId = `cli-profile-${retiredProfile}`;
    const enqueueIn = vi.fn();
    const load = vi.fn().mockRejectedValue(new SecretStoreUnavailableError());
    const deps = { secrets: { load }, jobs: { enqueueIn } } as unknown as RouterDeps;
    const tx = {
      $queryRaw: vi.fn(async () => [{ bypass: null }]),
      bot: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([
            { name: "Pinned", userId: actor.userId, space: { memberships: [] }, members: [] },
          ])
          .mockResolvedValue([]),
      },
      secret: { findMany: async () => [{ id: secretId, ciphertext: "remote" }] },
    } as unknown as Parameters<typeof credentials.prepareCliDisconnect>[1];
    const disconnect = () =>
      credentials.prepareCliDisconnect(deps, tx, actor, profileProvider, [
        { id: "login", secretId, updatedAt: new Date(0) },
      ]);
    await expect(disconnect()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(enqueueIn).not.toHaveBeenCalled();
    await disconnect();
    expect(enqueueIn).toHaveBeenCalledExactlyOnceWith(
      tx,
      expect.objectContaining({
        payload: { provider: profileProvider, userId: actor.userId, profileId: retiredProfile },
      }),
    );
    expect(load).not.toHaveBeenCalled();
  });

  it.each([null, "corrupt"])(
    "recovers the exact retired login from a scoped record key with %s ciphertext",
    async (ciphertext) => {
      const secretId = `cli-profile-${retiredProfile}`;
      const enqueueIn = vi.fn();
      const deps = {
        secrets: {
          load: async () => {
            throw new Error("damaged");
          },
        },
        jobs: { enqueueIn },
        prisma: { secret: { findFirst: async () => (ciphertext ? { ciphertext } : null) } },
      } as unknown as RouterDeps;
      const tx = {
        $queryRaw: vi.fn(async () => [{ bypass: null }]),
        bot: { findMany: async () => [] },
        secret: { findMany: async () => (ciphertext ? [{ id: secretId, ciphertext }] : []) },
      } as unknown as Parameters<typeof credentials.prepareCliDisconnect>[1];
      const existing = [
        { id: "login", secretId, updatedAt: new Date(0) },
        { id: "other", secretId: "cli-profile-invalid", updatedAt: new Date(0) },
      ];
      const { jobs } = await credentials.prepareCliDisconnect(
        deps,
        tx,
        actor,
        profileProvider,
        existing,
      );
      expect(jobs.map((job) => job.payload)).toEqual([
        { provider: profileProvider, userId: actor.userId, profileId: retiredProfile },
      ]);
      expect(
        (await credentials.prepareModelReconnectSettings(deps, actor, { secretId })).oldProfileId,
      ).toBe(retiredProfile);
    },
  );

  it.each([undefined, "/fixture"])(
    "records retired profiles despite damaged secrets with root %s",
    async (root) => {
      const provider = profileProvider;
      const existing = ["broken", "malformed", "invalid", "host", "good"].map(connection);
      const enqueueIn = vi.fn();
      const load = vi.fn(async (_: string, id: string) => {
        if (id === "broken-secret") throw new Error("corrupt");
        if (id === "invalid-secret") return JSON.stringify({ kind: "cli", profileId: "invalid" });
        if (id === "host-secret") return JSON.stringify({ kind: "cli" });
        return JSON.stringify({
          kind: "cli",
          profileId: id === "good-secret" ? retiredProfile : 5,
        });
      });
      const deps = { jobs: { enqueueIn }, secrets: { load } } as unknown as RouterDeps;
      const findMany = vi.fn().mockResolvedValue([]);
      const tx = {
        $queryRaw: vi.fn(async () => [{ bypass: null }]),
        bot: { findMany },
        secret: {
          findMany: async () =>
            existing.map(({ secretId }) => ({ id: secretId, ciphertext: "fake" })),
        },
      } as unknown as Parameters<typeof credentials.prepareCliDisconnect>[1];
      const disconnect = () =>
        credentials.prepareCliDisconnect(deps, tx, actor, provider, existing);
      try {
        vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", root);
        expect((await disconnect()).jobs).toHaveLength(1);
        expect(enqueueIn).toHaveBeenCalledWith(
          tx,
          expect.objectContaining({
            payload: { provider, userId: actor.userId, profileId: retiredProfile },
          }),
        );
        expect(findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              modelCredentialId: { in: ["broken", "malformed", "invalid", "good"] },
            }),
          }),
        );
        load.mockRejectedValueOnce(new SecretStoreUnavailableError());
        await expect(disconnect()).rejects.toBeInstanceOf(SecretStoreUnavailableError);
        expect(enqueueIn).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  function disconnectDeps(personalMain = false) {
    const connections = [connection("personal"), connection("work")];
    const tx = {
      $queryRaw: vi.fn(async () => [{ bypass: null }]),
      routine: { findMany: vi.fn().mockResolvedValue([{ spaceId: actor.spaceId }]) },
      spacePolicy: { findUnique: vi.fn().mockResolvedValue(null) },
      userModelRoleChoice: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      spaceModelRoleChoice: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      userModelCredential: {
        findMany: vi.fn(async () => connections),
        deleteMany: vi.fn(async () => ({ count: 1 })),
        count: vi.fn(async () => 0),
      },
      userVoiceCredential: { count: vi.fn(async () => 0) },
      secret: { deleteMany: vi.fn(async () => ({ count: 1 })) },
    };
    const cancelProvider = vi.fn(async () => undefined);
    const deps = {
      prisma: withModelRoles(
        { $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)) },
        personalMain ? [mainRole(actor, profileProvider, "fixture")] : [],
      ),
      oauthLogins: { cancelProvider },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
        agentRuntime: "pi",
      },
    } as unknown as RouterDeps;
    const handler = appHandler(deps);
    const call = async (body: unknown) =>
      handle(
        handler,
        new Request("http://127.0.0.1/rpc/models/disconnect", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: body }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
    return { tx, cancelProvider, call };
  }

  it.skipIf(process.platform !== "linux")(
    "protects an inbound bot override only when disconnecting its last usable connection",
    async () => {
      const { tx, call } = disconnectDeps(true);
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        const provider = connection("work").provider;
        expect((await call({ provider })).status).toBe(400);
        expect(tx.userModelCredential.deleteMany).not.toHaveBeenCalled();
        expect((await call({ provider, credentialId: "work" })).status).toBe(200);
        expect(tx.routine.findMany).toHaveBeenCalledOnce();
        expect((await disconnectDeps().call({ provider })).status).toBe(200);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("removes one connection and its rows, keeping the other account's", async () => {
    const { tx, cancelProvider, call } = disconnectDeps();
    const response = await call({ provider: "openai-codex", credentialId: "work" });
    expect(response.status).toBe(200);
    expect(cancelProvider).toHaveBeenCalledWith({
      userId: actor.userId,
      provider: "openai-codex",
      credentialId: "work",
    });
    const workRows = {
      where: {
        userId: actor.userId,
        provider: "openai-codex",
        OR: [{ credentialId: { in: ["work"] } }],
      },
    };
    // The account's models and every Space's own lose the connection.
    expect(tx.userModelRoleChoice.deleteMany).toHaveBeenCalledWith(workRows);
    expect(tx.spaceModelRoleChoice.deleteMany).toHaveBeenCalledWith(workRows);
    expect(tx.userModelCredential.deleteMany).toHaveBeenCalledWith({
      where: { userId: actor.userId, id: { in: ["work"] } },
    });
    expect(tx.secret.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "work-secret" },
    });
  });

  it("removes every connection of the provider for an app that names none", async () => {
    const { tx, call } = disconnectDeps();
    expect((await call({ provider: "openai-codex" })).status).toBe(200);
    const providerRows = {
      where: {
        userId: actor.userId,
        provider: "openai-codex",
        OR: [
          { credentialId: { in: ["personal", "work"] } },
          { credentialId: null, creditOfferingId: null },
        ],
      },
    };
    expect(tx.userModelRoleChoice.deleteMany).toHaveBeenCalledWith(providerRows);
    expect(tx.spaceModelRoleChoice.deleteMany).toHaveBeenCalledWith(providerRows);
    expect(tx.userModelCredential.deleteMany).toHaveBeenCalledWith({
      where: { userId: actor.userId, id: { in: ["personal", "work"] } },
    });
  });
});
