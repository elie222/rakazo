import { createRouterClient, onError } from "@orpc/server";
import {
  EncryptedSecretStore,
  loadConnection,
  saveConnection,
  storeBotSecret,
  vaultProvider,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { encodeExternalLoginReference, IDENTITY_CONFIRMATION_REQUIRED } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fakeCredentialProvider,
  providerDatabase,
} from "../../../../packages/adapters/src/credential-providers/external-login-use.test-support.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user_a",
  email: "user@example.test",
  isDeploymentOwner: true,
};
const ITEM = "item0000000000000000000001";
const SITE = "https://bank.example.test";
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const close of closers.splice(0)) await close();
});

function setup(options: { confirmed?: boolean; origins?: string } = {}) {
  const confirmation = { confirmed: options.confirmed ?? false };
  const db = providerDatabase();
  const secrets = new EncryptedSecretStore("test-only-encryption-key");
  if (options.origins !== undefined)
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", options.origins);
  const prisma = db.prisma as unknown as Record<string, unknown>;
  prisma.user = {
    findUniqueOrThrow: vi.fn(async () => ({ email: "user@example.test" })),
  };
  prisma.space = {
    ...(prisma.space as object),
    findUnique: vi.fn(async () => ({ pausedAt: null })),
  };
  prisma.spaceMember = {
    ...(prisma.spaceMember as object),
    findMany: vi.fn(async () => [
      {
        userId: "user_a",
        spaceId: actor.spaceId,
        space: { name: "Work" },
        member: { user: { name: "Dana", email: "user@example.test" } },
      },
    ]),
  };
  prisma.bot = {
    ...(prisma.bot as object),
    findFirst: vi.fn(async () => ({
      id: "bot-1",
      userId: "user_a",
      spaceId: "space-1",
      thread: null,
      computer: null,
    })),
  };
  const email = { send: vi.fn(async () => undefined) };
  const client = createRouterClient(
    createRouter({
      prisma,
      secrets,
      auth: { hasRecentIdentityConfirmation: vi.fn(async () => confirmation.confirmed) },
      email,
      env: { sandboxProvider: "fake" },
      events: { append: vi.fn(async () => undefined), notify: vi.fn(async () => undefined) },
      jobs: { enqueue: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) },
    } as unknown as RouterDeps),
    {
      context: { actor, sessionId: "session-1" } as never,
      // As the app does, so a domain error answers with its own status.
      interceptors: [onError((error, { path }) => handleRpcError(error, path))],
    },
  );
  return { db, secrets, client, email, confirmation };
}

describe("credential provider settings", () => {
  it("confirms identity before opening a direct vault and never returns its token", async () => {
    const direct = vaultProvider("1password")!;
    const open = vi.spyOn(direct, "connect").mockResolvedValue({ id: "vault-a", title: "Work" });
    const catalog = vi.spyOn(direct, "catalog").mockResolvedValue([
      {
        id: ITEM,
        title: "Bank",
        revision: 1,
        urls: [SITE],
        fields: [{ label: "password", hidden: true }],
      },
    ]);
    const { client, db, confirmation } = setup({ origins: "1password@user_a" });
    const api = client.credentialProviders;
    const input = { origin: direct.id, token: "fake-secret-for-this-test" };
    await expect(api.connect(input)).rejects.toMatchObject({
      code: IDENTITY_CONFIRMATION_REQUIRED,
    });
    expect(open).not.toHaveBeenCalled();
    confirmation.confirmed = true;
    await expect(
      api.connect({ ...input, origin: "https://gateway.example.test" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    catalog.mockRejectedValueOnce(new Error(input.token));
    const connection = await api.connect(input);
    expect(connection.initialSyncFailed).toBe(true);
    catalog.mockRejectedValueOnce(new Error(input.token));
    await expect(api.sync({ connectionId: connection.id })).rejects.toMatchObject({
      code: "PROVIDER_UNREACHABLE",
      status: 422,
    });
    expect((await api.sync({ connectionId: connection.id })).initialSyncFailed).toBeUndefined();
    expect(connection).toMatchObject({ label: "1Password · Work", tokenAuth: true, paired: true });
    expect(catalog.mock.calls[0]?.[0]).toEqual({ token: input.token, vaultId: "vault-a" });
    expect(await api.logins()).toMatchObject([{ site: SITE, itemId: ITEM }]);
    const status = await api.status();
    expect(status).toMatchObject({
      origins: [],
      tokenProviders: [{ id: direct.id, label: direct.label }],
    });
    expect(JSON.stringify([connection, status, db.secretRows(), db.vaultRows()])).not.toContain(
      input.token,
    );
    const id = { connectionId: connection.id };
    await expect(api.createPairing(id)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", "1password@user_b");
    await expect(api.sync(id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await api.status()).toMatchObject({
      available: true,
      connections: [{ allowed: false }],
    });
    await api.disconnect(id);
    expect(db.vaultRows()).toHaveLength(0);
    expect((await api.status()).connections).toHaveLength(0);
  });

  it("are hidden unless the deployment names a provider for this person", async () => {
    const { client } = setup({ origins: "http://127.0.0.1:8080@user_b" });
    expect(await client.credentialProviders.logins()).toEqual([]);
    expect(await client.credentialProviders.status()).toEqual({
      available: false,
      origins: [],
      connections: [],
    });
    await expect(
      client.credentialProviders.connect({ label: "Home", origin: "http://127.0.0.1:8080" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("connect an allowed provider, at most two, and pair it once after confirming it's you", async () => {
    const origin = "http://127.0.0.1:8080";
    const unconfirmed = setup({ origins: `${origin}@user_a` });
    await expect(
      unconfirmed.client.credentialProviders.connect({
        label: "Other",
        origin: "http://10.0.0.9:1",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const connection = await unconfirmed.client.credentialProviders.connect({
      label: "Home vault",
      origin: `${origin}/`,
    });
    expect(connection).toMatchObject({ origin, paired: false, allowed: true });
    await expect(
      unconfirmed.client.credentialProviders.createPairing({ connectionId: connection.id }),
    ).rejects.toMatchObject({ code: IDENTITY_CONFIRMATION_REQUIRED });
    await unconfirmed.client.credentialProviders.connect({ label: "Second", origin });
    await expect(
      unconfirmed.client.credentialProviders.connect({ label: "Third", origin }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const confirmed = setup({ confirmed: true, origins: `${origin}@user_a` });
    const created = await confirmed.client.credentialProviders.connect({ label: "Home", origin });
    const { pairing } = await confirmed.client.credentialProviders.createPairing({
      connectionId: created.id,
    });
    expect(pairing).toMatch(new RegExp(`^ecp1\\.${created.id}\\.user_a\\.[A-Za-z0-9_-]{43}$`));
    const stored = await loadConnection(
      { prisma: confirmed.db.prisma, secretStore: confirmed.secrets },
      "user_a",
      created.id,
    );
    expect(stored?.key).toBe(pairing.split(".")[3]);
    await confirmed.client.credentialProviders.disconnect({ connectionId: created.id });
    expect((await confirmed.client.credentialProviders.status()).connections).toEqual([]);
  });

  it("keeps a provider gone when it is disconnected while being paired", async () => {
    const origin = "http://127.0.0.1:8080";
    const { client, db, secrets } = setup({ confirmed: true, origins: `${origin}@user_a` });
    const created = await client.credentialProviders.connect({ label: "Home", origin });
    const put = secrets.put.bind(secrets);
    secrets.put = async (...args) => {
      await client.credentialProviders.disconnect({ connectionId: created.id });
      return put(...args);
    };
    await expect(
      client.credentialProviders.createPairing({ connectionId: created.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      await loadConnection({ prisma: db.prisma, secretStore: secrets }, "user_a", created.id),
    ).toBeUndefined();
  });

  it("requires confirmation and a listed collection, then verifies the gateway granted exactly that scope", async () => {
    const origin = "http://127.0.0.1:8080";
    const { client, db, secrets, confirmation } = setup({
      confirmed: true,
      origins: `${origin}@user_a`,
    });
    const store = { prisma: db.prisma, secretStore: secrets };
    const rpc = client.credentialProviders;
    const { id: connectionId } = await rpc.connect({ label: "Home", origin });
    await rpc.createPairing({ connectionId });
    const stored = (await loadConnection(store, actor.userId, connectionId))!;
    const choice = { id: "work", name: "Work" };
    const advertised = {
      sharing: { choices: [choice] } as unknown,
      fields: [],
      key: Buffer.from(stored.key!, "base64url"),
      connectionId,
      userId: actor.userId,
    };
    const provider = await fakeCredentialProvider(advertised);
    closers.push(provider.close);
    await saveConnection(store, actor, { ...stored, origin: provider.origin });
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", `${provider.origin}@user_a`);
    expect((await rpc.sync({ connectionId })).sharing).toEqual(advertised.sharing);
    const grant = { collectionId: choice.id, bots: ["bot-1"] };
    confirmation.confirmed = false;
    await expect(rpc.sync({ connectionId, grant })).rejects.toMatchObject({
      code: IDENTITY_CONFIRMATION_REQUIRED,
    });
    confirmation.confirmed = true;
    await expect(
      rpc.sync({ connectionId, grant: { ...grant, collectionId: "private" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      rpc.sync({ connectionId, grant: { ...grant, bots: ["bot-other-space"] } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(provider.control.requests).toBe(1);
    advertised.sharing = { selected: choice, bots: "any" };
    await expect(rpc.sync({ connectionId, grant })).rejects.toMatchObject({
      code: "UNPROCESSABLE_CONTENT",
    });
    // A refresh cannot silently accept a broader grant than the user requested.
    await expect(rpc.sync({ connectionId })).rejects.toMatchObject({
      code: "PROVIDER_UNREACHABLE",
    });
    expect((await rpc.status()).connections[0]?.sharing).toEqual({ choices: [choice] });
    advertised.sharing = { selected: choice, bots: grant.bots };
    expect((await rpc.sync({ connectionId, grant })).sharing).toEqual(advertised.sharing);
    const requests = provider.control.requests;
    expect((await rpc.sync({ connectionId, grant })).sharing).toEqual(advertised.sharing);
    expect(provider.control.requests).toBe(requests);
    await expect(
      rpc.sync({ connectionId, grant: { ...grant, bots: "any" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("reads the provider's items and saves a login from one of its sites", async () => {
    const catalog = [
      {
        id: ITEM,
        title: "Bank",
        urls: [`${SITE}/login`, "http://plain.example.test"],
        revision: 1,
        fields: [
          { label: "username", hidden: false },
          { label: "password", hidden: true },
        ],
      },
    ];
    const listed = "http://127.0.0.1:8080";
    const { client, db, secrets } = setup({ confirmed: true, origins: `${listed}@user_a` });
    const store = { prisma: db.prisma, secretStore: secrets };
    const connection = await client.credentialProviders.connect({ label: "Home", origin: listed });
    await expect(
      client.credentialProviders.sync({ connectionId: connection.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Pair this provider first." });
    await client.credentialProviders.createPairing({ connectionId: connection.id });
    // A provider paired with the key the person was shown, listening where the test put it.
    const stored = (await loadConnection(store, "user_a", connection.id))!;
    const provider = await fakeCredentialProvider({
      key: Buffer.from(stored.key!, "base64url"),
      connectionId: connection.id,
      userId: "user_a",
      fields: [],
      catalog,
    });
    closers.push(provider.close);
    await saveConnection(store, actor, { ...stored, origin: provider.origin });
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", `${provider.origin}@user_a`);
    provider.control.behavior = "bad_signature";
    await expect(
      client.credentialProviders.sync({ connectionId: connection.id }),
    ).rejects.toMatchObject({ code: "PROVIDER_UNREACHABLE" });
    provider.control.behavior = "ok";
    const synced = await client.credentialProviders.sync({ connectionId: connection.id });
    expect(synced.items).toEqual(catalog);
    expect(synced.syncedAt).not.toBeNull();
    // Pairing again rotates the key: the catalog read under the old one is dropped until a sync.
    await client.credentialProviders.createPairing({ connectionId: connection.id });
    const [repaired] = (await client.credentialProviders.status()).connections;
    expect(repaired).toMatchObject({ paired: true, syncedAt: null, items: [] });
    const rekeyed = (await loadConnection(store, "user_a", connection.id))!;
    await saveConnection(store, actor, { ...rekeyed, origin: provider.origin });
    // The provider still holds the old key, so it can't answer until it is paired again.
    await expect(
      client.credentialProviders.sync({ connectionId: connection.id }),
    ).rejects.toMatchObject({ code: "PROVIDER_UNREACHABLE" });
    const repairedProvider = await fakeCredentialProvider({
      key: Buffer.from(rekeyed.key!, "base64url"),
      connectionId: connection.id,
      userId: "user_a",
      fields: [],
      catalog,
    });
    closers.push(repairedProvider.close);
    await saveConnection(store, actor, { ...rekeyed, origin: repairedProvider.origin });
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", `${repairedProvider.origin}@user_a`);
    expect((await client.credentialProviders.sync({ connectionId: connection.id })).items).toEqual(
      catalog,
    );
    const second = connection;
    // Each item is already a login, without anyone saving it.
    const [mirrored] = await client.credentialProviders.logins();
    expect(mirrored).toMatchObject({
      name: "bank",
      title: "Bank",
      site: SITE,
      itemId: ITEM,
    });

    await expect(
      client.credentialProviders.saveLogin({
        connectionId: second.id,
        itemId: ITEM,
        site: "http://plain.example.test",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const login = await client.credentialProviders.saveLogin({
      connectionId: second.id,
      itemId: ITEM,
      site: `${SITE}/login`,
    });
    expect(login).toMatchObject({
      site: SITE,
      connectionId: second.id,
      itemId: ITEM,
      fields: catalog[0]!.fields,
    });
    expect(await client.credentialProviders.logins()).toEqual([mirrored, login]);
    // The vault editor can't replace it with typed values.
    await expect(
      client.vault.put({
        destination: { name: login.name, origin: SITE, auth: { type: "login" } },
        value: JSON.stringify({
          fields: [{ label: "Password", value: "typed", hidden: true }],
        }),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Reveal shows no values and no provider ids.
    const revealed = await client.vault.reveal({ name: login.name });
    expect(revealed).toEqual({ fields: [] });

    // A login the person renamed is theirs: it stays when its item goes. One the app made from a
    // new item goes when the provider is disconnected.
    await client.credentialProviders.saveLogin({ name: mirrored!.name, title: "My bank" });
    catalog.splice(0, 1, { ...catalog[0]!, id: "item0000000000000000000002", title: "Shop" });
    await client.credentialProviders.sync({ connectionId: connection.id });
    const titles = async () => (await client.credentialProviders.logins()).map((it) => it.title);
    expect(await titles()).toEqual(["My bank", login.title, "Shop"]);
    await client.credentialProviders.disconnect({ connectionId: connection.id });
    expect(await titles()).toEqual(["My bank", login.title]);
  });

  it("does not save a provider login over fields a sync changed meanwhile", async () => {
    const { client, db, secrets } = setup({ origins: "http://127.0.0.1:8080@user_a" });
    const saveReference = (fields: Array<{ label: string; hidden: boolean }>) =>
      storeBotSecret({
        prisma: db.prisma,
        secretStore: secrets,
        scope: { userId: "user_a", spaceId: "space-1" },
        destination: { name: "bank", origin: SITE, auth: { type: "login" } },
        plaintext: encodeExternalLoginReference({ v: 1, connection: "c1", item: ITEM, fields }),
        credentialProvider: true,
      });
    await saveReference([{ label: "password", hidden: true }]);
    const synced = [
      { label: "username", hidden: false },
      { label: "password", hidden: true },
    ];
    const put = secrets.put.bind(secrets);
    secrets.put = async (...args) => {
      secrets.put = put;
      await saveReference(synced);
      return put(...args);
    };
    await expect(
      client.credentialProviders.saveLogin({ name: "bank", title: "My bank" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await client.credentialProviders.logins()).toMatchObject([{ fields: synced }]);
  });

  it("does not open unrelated contacts to list provider logins", async () => {
    const { client, db, secrets } = setup({ origins: "http://127.0.0.1:8080@user_a" });
    db.vaultRows().push({
      id: "contact-1",
      userId: "user_a",
      spaceId: null,
      name: "contact",
      origin: "",
      auth: { type: "contact" },
      ciphertext: "unused",
    });
    const load = vi.spyOn(secrets, "load");
    expect(await client.credentialProviders.logins()).toEqual([]);
    expect(load).not.toHaveBeenCalled();
  });

  it("lists provider logins past a login saved before today's site rules", async () => {
    const listed = "http://127.0.0.1:8080";
    const { client, db, secrets } = setup({ origins: `${listed}@user_a` });
    const { ciphertext } = await secrets.put(
      JSON.stringify({ fields: [{ label: "Password", value: "old", hidden: true }] }),
      {
        operationId: "1",
        traceId: "1",
        userId: "user_a",
        spaceId: "space-1",
        signal: new AbortController().signal,
      },
      { recordId: "legacy-1" },
    );
    db.vaultRows().push({
      id: "legacy-1",
      userId: "user_a",
      spaceId: null,
      name: "legacy",
      origin: "http://legacy.example.test",
      auth: { type: "login" },
      ciphertext,
    });
    expect(await client.credentialProviders.logins()).toEqual([]);
  });

  it("lists provider logins past a login whose value can't be opened", async () => {
    const listed = "http://127.0.0.1:8080";
    const { client, db } = setup({ origins: `${listed}@user_a` });
    db.vaultRows().push({
      id: "lost-1",
      userId: "user_a",
      spaceId: null,
      name: "lost",
      origin: SITE,
      auth: { type: "login" },
      // A vault-key value that names no key, so nothing opens it.
      ciphertext: "rkz1:",
    });
    expect(await client.credentialProviders.logins()).toEqual([]);
  });
});
