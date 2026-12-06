import { randomBytes } from "node:crypto";
import { createRouterClient, onError } from "@orpc/server";
import { createConnection, EncryptedSecretStore, findProviderLogin } from "@rakazo/adapters";
import {
  fakeSaveGateway,
  providerDatabase,
} from "@rakazo/adapters/credential-provider-test-support";
import type { Actor } from "@rakazo/contracts";
import type { Mock } from "vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";

// The save routes against a provider that speaks the real save protocol.

const recorded = vi.hoisted(() => vi.fn(async (_event: unknown) => undefined));
vi.mock("@rakazo/db", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  recordSecurityEvent: recorded,
}));

const actor: Actor = {
  spaceId: "space-1",
  userId: "user_a",
  email: "user@example.test",
  isDeploymentOwner: true,
};
const SITE = "https://site.example.test";
const PASSWORD = "CANARY-provider-save-7731";
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  recorded.mockClear();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const close of closers.splice(0)) await close();
});

async function setup(options: { confirmed?: boolean; saving?: boolean } = {}) {
  const db = providerDatabase();
  const secrets = new EncryptedSecretStore("test-only-encryption-key");
  const prisma = db.prisma as unknown as Record<string, unknown>;
  prisma.user = { findUniqueOrThrow: vi.fn(async () => ({ email: "user@example.test" })) };
  prisma.space = {
    ...(prisma.space as object),
    findUnique: vi.fn(async () => ({ pausedAt: null })),
  };
  prisma.bot = {
    ...(prisma.bot as object),
    findMany: vi.fn(async () => [{ id: "bot-1", name: "Example bot" }]),
    count: vi.fn(async ({ where }: { where: { id: string } }) => (where.id === "bot-1" ? 1 : 0)),
  };
  const events = { publishSpaceChange: vi.fn(async () => undefined) };
  const client = createRouterClient(
    createRouter({
      prisma,
      secrets,
      auth: { hasRecentIdentityConfirmation: vi.fn(async () => options.confirmed ?? true) },
      env: { sandboxProvider: "fake" },
      events: {
        append: vi.fn(async () => undefined),
        notify: vi.fn(async () => undefined),
        ...events,
      },
      jobs: { enqueue: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) },
    } as unknown as RouterDeps),
    {
      context: { actor, sessionId: "session-1" } as never,
      interceptors: [onError((error, { path }) => handleRpcError(error, path))],
    },
  );
  const store = { prisma: db.prisma, secretStore: secrets };
  const key = randomBytes(32);
  const connectionId = "conn_example_01";
  const gateway = await fakeSaveGateway({ key, connectionId, userId: actor.userId });
  closers.push(gateway.close);
  gateway.control.saving = options.saving ?? true;
  vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", `${gateway.origin}@user_a`);
  await createConnection(
    store,
    actor,
    {
      id: connectionId,
      v: 1,
      label: "Example provider",
      origin: gateway.origin,
      key: key.toString("base64url"),
      createdAt: new Date().toISOString(),
    },
    2,
  );
  return { db, secrets, client, store, gateway, connectionId, events };
}

/** Lets the provider be asked again: it is asked at most every 10 seconds per save. */
function later() {
  vi.setSystemTime(Date.now() + 11_000);
}

const fields = [
  { label: "Benutzername", value: "alex@example.test", hidden: false },
  { label: "Passwort", value: PASSWORD, hidden: true },
];

describe("saving a login to a provider", () => {
  it("is offered only for a provider that announces it", async () => {
    const off = await setup({ saving: false });
    expect((await off.client.credentialProviders.saveTargets()).providers).toEqual([]);
    await expect(
      off.client.credentialProviders.requestSave({
        connectionId: off.connectionId,
        bot: "*",
        site: SITE,
        fields,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const on = await setup();
    expect((await on.client.credentialProviders.saveTargets()).providers).toEqual([
      { connectionId: on.connectionId, label: "Example provider" },
    ]);
  });

  it("needs a recent identity confirmation", async () => {
    const { client, connectionId, gateway } = await setup({ confirmed: false });
    await expect(
      client.credentialProviders.requestSave({ connectionId, bot: "*", site: SITE, fields }),
    ).rejects.toMatchObject({ code: "IDENTITY_CONFIRMATION_REQUIRED" });
    expect(gateway.control.saves.size).toBe(0);
  });

  it("waits for approval, then saves a provider login and keeps no value", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, connectionId, gateway, db, store, secrets } = await setup();
    const pending = await client.credentialProviders.requestSave({
      connectionId,
      bot: "*",
      site: `${SITE}/login`,
      title: "Example site",
      fields,
      otp: "JBSWY3DPEHPK3PXP",
    });
    expect(pending).toMatchObject({
      state: "pending",
      title: "Example site",
      site: SITE,
      login: null,
    });
    expect(pending.code).toMatch(/^[a-z2-7]{8}$/);
    expect(gateway.control.sent(pending.requestId)).toEqual({
      bot: "*",
      fields: [
        { hidden: false, label: "username", value: "alex@example.test" },
        { hidden: true, label: "password", value: PASSWORD },
      ],
      origin: SITE,
      otp: "otpauth://totp/Example%20site?secret=JBSWY3DPEHPK3PXP&algorithm=SHA1&digits=6&period=30",
      title: "Example site",
    });

    expect(
      await client.credentialProviders.saves().then((saves) => saves.map((s) => s.state)),
    ).toEqual(["pending"]);
    gateway.control.approve(pending.requestId);
    // Asked again only after 10 seconds.
    expect(
      (await client.credentialProviders.saveStatus({ requestId: pending.requestId })).state,
    ).toBe("pending");
    later();
    const saved = await client.credentialProviders.saveStatus({ requestId: pending.requestId });
    expect(saved.state).toBe("saved");
    // The vault gets the login from the provider's catalog, as for any listed item.
    const login = await findProviderLogin(store, actor, saved.login ?? "");
    expect(login?.row).toMatchObject({ title: "Example site", origin: SITE });
    expect(login?.reference).toMatchObject({
      connection: connectionId,
      item: gateway.control.saves.get(pending.requestId)?.itemId,
      fields: [
        { label: "username", hidden: false },
        { label: "password", hidden: true },
      ],
      code: true,
    });

    // No value anywhere Rakazo keeps things.
    for (const row of db.secretRows())
      expect(await secrets.load(row.ciphertext, row.id)).not.toContain(PASSWORD);
    for (const row of db.vaultRows()) expect(JSON.stringify(row)).not.toContain(PASSWORD);
  });

  it("takes a provider's answer that it saved at once", async () => {
    const { client, connectionId, gateway, store, events } = await setup();
    gateway.control.approveOnArrival = true;
    const sent = await client.credentialProviders.requestSave({
      connectionId,
      bot: "*",
      site: SITE,
      title: "Example site",
      fields,
    });
    expect(sent.state).toBe("saved");
    expect((await findProviderLogin(store, actor, sent.login ?? ""))?.row).toMatchObject({
      title: "Example site",
    });
    expect(events.publishSpaceChange).toHaveBeenCalled();
  });

  it("records nothing from a status check that lost its lease", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, connectionId, gateway, db, secrets } = await setup();
    const sent = await client.credentialProviders.requestSave({
      connectionId,
      bot: "*",
      site: SITE,
      fields,
    });
    gateway.control.approve(sent.requestId);
    later();
    const raw = (db.prisma as unknown as { $queryRaw: Mock }).$queryRaw;
    const answer = raw.getMockImplementation()!;
    // Another process holds the lease by the time this check writes.
    raw.mockImplementation(async (sql: TemplateStringsArray, ...values: unknown[]) =>
      sql.join("").includes("FOR SHARE") ? [] : answer(sql, ...values),
    );
    await expect(
      client.credentialProviders.saveStatus({ requestId: sent.requestId }),
    ).rejects.toThrow();
    const row = db.secretRows().find((entry) => entry.kind.endsWith(sent.requestId));
    expect(JSON.parse(await secrets.load(row!.ciphertext, row!.id)).state).toBe("pending");
  });

  it("stops asking a provider the deployment no longer allows", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, connectionId, gateway } = await setup();
    const sent = await client.credentialProviders.requestSave({
      connectionId,
      bot: "*",
      site: SITE,
      fields,
    });
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", "http://other.example.test@user_a");
    const asked = gateway.control.requests.length;
    later();
    expect((await client.credentialProviders.saveStatus({ requestId: sent.requestId })).state).toBe(
      "expired",
    );
    expect(gateway.control.requests.length).toBe(asked);
  });

  it("ends on a rejection or an expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, connectionId, gateway } = await setup();
    const send = () =>
      client.credentialProviders.requestSave({ connectionId, bot: "*", site: SITE, fields });
    const rejected = await send();
    const expired = await send();
    gateway.control.end(rejected.requestId, "rejected");
    gateway.control.end(expired.requestId, "expired");
    later();
    expect(
      (await client.credentialProviders.saveStatus({ requestId: rejected.requestId })).state,
    ).toBe("rejected");
    expect(
      (await client.credentialProviders.saveStatus({ requestId: expired.requestId })).state,
    ).toBe("expired");
  });

  it("keeps waiting on a request the provider forgot until it would have expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, connectionId, gateway } = await setup();
    const sent = await client.credentialProviders.requestSave({
      connectionId,
      bot: "*",
      site: SITE,
      fields,
    });
    gateway.control.forget(sent.requestId);
    later();
    expect((await client.credentialProviders.saveStatus({ requestId: sent.requestId })).state).toBe(
      "pending",
    );
    vi.setSystemTime(Date.parse(sent.expiresAt ?? "") + 1);
    expect((await client.credentialProviders.saveStatus({ requestId: sent.requestId })).state).toBe(
      "expired",
    );
  });

  it("ends a save past its expiry while the provider is down", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, connectionId, gateway } = await setup();
    const sent = await client.credentialProviders.requestSave({
      connectionId,
      bot: "*",
      site: SITE,
      fields,
    });
    gateway.control.down = true;
    later();
    expect((await client.credentialProviders.saveStatus({ requestId: sent.requestId })).state).toBe(
      "pending",
    );
    vi.setSystemTime(Date.parse(sent.expiresAt ?? "") + 1);
    expect((await client.credentialProviders.saveStatus({ requestId: sent.requestId })).state).toBe(
      "expired",
    );
  });

  it("ends a save at its first expiry even when the provider moves it later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, connectionId, gateway } = await setup();
    const sent = await client.credentialProviders.requestSave({
      connectionId,
      bot: "*",
      site: SITE,
      fields,
    });
    const held = gateway.control.saves.get(sent.requestId);
    if (held) held.expiresAt = Date.now() + 3_600_000;
    vi.setSystemTime(Date.parse(sent.expiresAt ?? "") + 1);
    expect((await client.credentialProviders.saveStatus({ requestId: sent.requestId })).state).toBe(
      "expired",
    );
  });

  it("does not count a save past its expiry as waiting", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, connectionId } = await setup();
    const send = () =>
      client.credentialProviders.requestSave({ connectionId, bot: "*", site: SITE, fields });
    const [first] = [await send(), await send(), await send()];
    vi.setSystemTime(Date.parse(first?.expiresAt ?? "") + 1);
    await expect(send()).resolves.toMatchObject({ state: "pending" });
  });

  it("allows three waiting saves at once", async () => {
    const { client, connectionId } = await setup();
    const send = () =>
      client.credentialProviders.requestSave({ connectionId, bot: "*", site: SITE, fields });
    await send();
    await send();
    await send();
    await expect(send()).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });

  it("lets only one of the person's bots in this Space be named", async () => {
    const { client, connectionId, gateway } = await setup();
    expect((await client.credentialProviders.saveTargets()).bots).toEqual([
      { botId: "bot-1", name: "Example bot" },
    ]);
    await expect(
      client.credentialProviders.requestSave({
        connectionId,
        bot: "bot-other",
        site: SITE,
        fields,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(gateway.control.saves.size).toBe(0);
    await client.credentialProviders.requestSave({
      connectionId,
      bot: "bot-1",
      site: SITE,
      fields,
    });
    expect(gateway.control.saves.size).toBe(1);
  });

  it("sends no title or value with control characters, which the provider shows its owner", async () => {
    const { client, connectionId, gateway } = await setup();
    const send = (title: string, username: string) =>
      client.credentialProviders.requestSave({
        connectionId,
        bot: "*",
        site: SITE,
        title,
        fields: [{ ...fields[0]!, value: username }, fields[1]!],
      });
    for (const text of ["Shop\rSite", "Shop\nSite", "Shop\u001b[2KSite"]) {
      await expect(send(text, "alex@example.test")).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(send("Shop", `alex${text}`)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(gateway.control.saves.size).toBe(0);
  });

  it("sends no extra field whose label has control characters", async () => {
    const { client, connectionId, gateway } = await setup();
    await expect(
      client.credentialProviders.requestSave({
        connectionId,
        bot: "*",
        site: SITE,
        fields: [...fields, { label: "PIN\u001b[2K", value: "1234", hidden: true }],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(gateway.control.saves.size).toBe(0);
  });

  it("records and follows a save whose answer was lost", async () => {
    const { client, connectionId, gateway } = await setup();
    gateway.control.down = true;
    await expect(
      client.credentialProviders.requestSave({ connectionId, bot: "*", site: SITE, fields }),
    ).rejects.toThrow();
    expect(recorded).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "credential.created",
        metadata: expect.objectContaining({ result: "requested" }),
      }),
    );
    expect((await client.credentialProviders.saves()).map((save) => save.state)).toEqual([
      "pending",
    ]);
  });

  it("forgets a save the provider refused", async () => {
    const { client, connectionId, gateway } = await setup();
    gateway.control.refuse = 400;
    await expect(
      client.credentialProviders.requestSave({ connectionId, bot: "*", site: SITE, fields }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await client.credentialProviders.saves()).toEqual([]);
  });
});
