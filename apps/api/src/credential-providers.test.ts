import { createRouterClient } from "@orpc/server";
import { EncryptedSecretStore, loadConnection, saveConnection } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { IDENTITY_CONFIRMATION_REQUIRED } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fakeCredentialProvider,
  providerDatabase,
} from "../../../packages/adapters/src/credential-providers/external-login-use.test-support.js";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user_a",
  email: "user@example.test",
  isDeploymentOwner: true,
};
const ITEM = "bxatl15s3iofy90u07pklaqyun";
const SITE = "https://tavor.example.test";
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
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
  prisma.spaceMember = {
    ...(prisma.spaceMember as object),
    findMany: vi.fn(async () => [
      { userId: "user_a", member: { user: { name: "Dana", email: "user@example.test" } } },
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
    { context: { actor, sessionId: "session-1" } as never },
  );
  return { db, secrets, client, email, confirmation };
}

describe("credential provider settings", () => {
  it("are hidden unless the deployment names a provider for this person", async () => {
    const { client } = setup({ origins: "http://127.0.0.1:18184@user_b" });
    expect(await client.credentialProviders.logins()).toEqual([]);
    expect(await client.credentialProviders.status()).toEqual({
      available: false,
      origins: [],
      connections: [],
    });
    await expect(
      client.credentialProviders.connect({ label: "Home", origin: "http://127.0.0.1:18184" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("connect an allowed provider, at most two, and pair it once after confirming it's you", async () => {
    const origin = "http://127.0.0.1:18184";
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
    expect(connection).toMatchObject({ origin, strict: true, paired: false, allowed: true });
    await expect(
      unconfirmed.client.credentialProviders.createPairing({ connectionId: connection.id }),
    ).rejects.toMatchObject({ code: IDENTITY_CONFIRMATION_REQUIRED });
    await expect(
      unconfirmed.client.credentialProviders.setStrict({
        connectionId: connection.id,
        strict: false,
      }),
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
    expect(confirmed.email.send).toHaveBeenCalledOnce();
    expect(JSON.stringify(confirmed.email.send.mock.calls)).not.toContain(stored?.key);
    await confirmed.client.credentialProviders.disconnect({ connectionId: created.id });
    expect((await confirmed.client.credentialProviders.status()).connections).toEqual([]);
  });

  it("reads the provider's items and saves a login from one of its sites", async () => {
    const catalog = [
      {
        id: ITEM,
        title: "Tavor",
        urls: [`${SITE}/login`, "http://plain.example.test"],
        revision: 1,
        fields: [
          { label: "username", hidden: false },
          { label: "password", hidden: true },
        ],
      },
    ];
    const listed = "http://127.0.0.1:18184";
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
    ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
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
    ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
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
    // Each item is already a login that asks first, without anyone saving it.
    const [mirrored] = await client.credentialProviders.logins();
    expect(mirrored).toMatchObject({
      name: "tavor",
      title: "Tavor",
      site: SITE,
      itemId: ITEM,
      fillWithoutAsking: false,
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
      fillWithoutAsking: false,
      fields: catalog[0]!.fields,
    });
    expect(await client.credentialProviders.logins()).toEqual([mirrored, login]);
    // Fill without asking needs a strict login bot.
    await expect(
      client.credentialProviders.saveLogin({ name: login.name, fillWithoutAsking: true }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Make a bot a login bot first." });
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
  });
});
