import { randomBytes } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { ExternalLoginReference, ProviderCatalogItem } from "@rakazo/contracts";
import { encodeExternalLoginReference, encodeLoginSecret } from "@rakazo/contracts";
import type { Mock } from "vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InfisicalSecretStore } from "../providers/secret-store/infisical/infisical-secret-store.js";
import {
  forgetBotSecret,
  listBotSecrets,
  listSiteLogins,
  listVaultItems,
  storeBotSecret,
} from "../secrets/bot-secrets.js";
import { infisicalFake } from "../secrets/secret-store-fake.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import {
  catalogKind,
  connectionKind,
  createConnection,
  deleteProviderRows,
  loadConnection,
  mirrorKind,
  saveCatalog,
  saveCatalogFailure,
  saveConnection,
} from "./credential-provider-store.js";
import { findProviderLogin } from "./external-login-use.js";
import { fakeCredentialProvider, providerDatabase } from "./external-login-use.test-support.js";
import {
  forgetConnectionLogins,
  mirrorProviderLogins,
  PROVIDER_CATALOG_FRESH_MS,
  refreshProviderLogins,
} from "./provider-logins-sync.js";

const SITE = "https://bank.example.test";
const ITEM = "item0000000000000000000001";
const OTHER = "c".repeat(26);
const scope = { userId: "user_a", spaceId: "space-1" };
/** The lease a provider read holds while it saves the list. */
const lease = { key: "credential-provider-catalog:test", fence: 1 };
const fields = [
  { label: "username", hidden: false },
  { label: "password", hidden: true },
];
const item = (id: string, title: string, urls: string[]): ProviderCatalogItem => ({
  id,
  title,
  urls,
  fields,
  revision: 1,
});
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const close of closers.splice(0)) await close();
});

function setup(secretStore: SecretStore = new EncryptedSecretStore("test-only-key")) {
  const db = providerDatabase();
  const publishSpaceChange = vi.fn(async (_scope: string, _kind: string) => {});
  const deps = {
    prisma: db.prisma,
    secretStore,
    events: { publishSpaceChange },
  };
  const logins = async () =>
    Promise.all(
      (await listVaultItems(deps.prisma, deps.secretStore, scope)).map(async (row) => ({
        name: row.name,
        origin: row.origin,
        title: row.title,
        reference: (await findProviderLogin(deps, scope, row.name))?.reference,
      })),
    );
  const saveProviderLogin = (name: string, reference: ExternalLoginReference, title: string) =>
    storeBotSecret({
      ...deps,
      scope,
      destination: { name, origin: SITE, auth: { type: "login" } },
      plaintext: encodeExternalLoginReference(reference),
      title,
      credentialProvider: true,
    });
  return { db, deps, logins, saveProviderLogin, publishSpaceChange };
}

/** A paired connection to a provider that lists `catalog`, named for this person. */
async function connected(deps: ReturnType<typeof setup>["deps"], catalog: ProviderCatalogItem[]) {
  const key = randomBytes(32);
  const id = `c${randomBytes(9).toString("base64url")}`;
  const provider = await fakeCredentialProvider({
    key,
    connectionId: id,
    userId: scope.userId,
    fields: [],
    catalog,
  });
  closers.push(provider.close);
  vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", `${provider.origin}@${scope.userId}`);
  await createConnection(
    deps,
    scope,
    {
      id,
      v: 1,
      label: "Home",
      origin: provider.origin,
      createdAt: new Date().toISOString(),
      key: key.toString("base64url"),
    },
    10,
  );
  return { id, provider };
}

const GATEWAY = "http://gateway.example.test:8080";

/** A paired connection whose saved list is `items`, without asking any provider. */
async function listed(deps: ReturnType<typeof setup>["deps"], items: ProviderCatalogItem[]) {
  const id = `c${randomBytes(9).toString("base64url")}`;
  vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", `${GATEWAY}@${scope.userId}`);
  await createConnection(
    deps,
    scope,
    {
      id,
      v: 1,
      label: "Home",
      origin: GATEWAY,
      createdAt: new Date().toISOString(),
      key: randomBytes(32).toString("base64url"),
    },
    10,
  );
  await relist(deps, id, items);
  return id;
}

/** Saves the provider's list again, as a later read does. */
async function relist(
  deps: ReturnType<typeof setup>["deps"],
  id: string,
  items: ProviderCatalogItem[],
) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 1000);
  await saveCatalog(deps, scope, (await loadConnection(deps, scope.userId, id))!, items, lease);
}

describe("provider logins mirrored from the provider's items", () => {
  it("keeps a collection out of separate vaults and hidden from other bots, even in a new Space", async () => {
    const { db, deps, saveProviderLogin } = setup();
    const id = await listed(deps, []);
    // A login kept across pairing may already refer to the same item, with unchanged fields.
    const reference: ExternalLoginReference = { v: 1, connection: id, item: OTHER, fields };
    await saveProviderLogin("mine", reference, "Mine");
    await saveProviderLogin("retained", { ...reference, item: "outside" }, "Outside collection");
    // Discovery and the grant below share a timestamp on the frozen clock.
    const connection = (await loadConnection(deps, scope.userId, id))!;
    const choice = { id: "work", name: "Work" };
    await saveCatalog(deps, scope, connection, [], lease, false, { choices: [choice] });
    await mirrorProviderLogins(deps, scope);
    const find = deps.prisma.vaultCredential.findMany as unknown as Mock;
    const read = find.getMockImplementation()!;
    find.mockImplementationOnce(async (args) => {
      const rows = await read(args);
      await saveProviderLogin("mine", reference, "Renamed during sync");
      return rows;
    });
    const allowed = { ...scope, botId: "bot-1" };
    const other = { ...scope, botId: "bot-2", spaceId: "new-space" };
    await saveCatalog(
      deps,
      scope,
      connection,
      [item(ITEM, "Bank", [SITE]), item(OTHER, "Other", [SITE])],
      lease,
      false,
      { selected: choice, bots: [allowed.botId] },
    );
    await mirrorProviderLogins(deps, scope);
    expect(await listVaultItems(deps.prisma, deps.secretStore, scope)).toMatchObject([
      { name: "bank", allBots: false, botIds: [allowed.botId] },
      { name: "mine", title: "Renamed during sync", allBots: false, botIds: [allowed.botId] },
      { name: "retained", allBots: false, botIds: [allowed.botId] },
    ]);
    expect(await listBotSecrets(deps.prisma, deps.secretStore, other)).toEqual([]);
    expect(await listSiteLogins(deps.prisma, deps.secretStore, other, SITE)).toEqual([]);
    expect(await forgetBotSecret(deps.prisma, other, "bank")).toEqual({ removed: false });
    expect(await forgetBotSecret(deps.prisma, other, "mine")).toEqual({ removed: false });
    expect(await forgetBotSecret(deps.prisma, other, "retained")).toEqual({ removed: false });
    // A provider login shows its labels here too.
    const seen = await listSiteLogins(deps.prisma, deps.secretStore, allowed, SITE);
    expect(seen).toHaveLength(3);
    expect(seen.every((login) => login.fields?.length)).toBe(true);
    db.useOwnVault(scope.spaceId);
    await mirrorProviderLogins(deps, scope);
    expect(await listVaultItems(deps.prisma, deps.secretStore, scope)).toEqual([]);
  });

  it("are made for each item with an HTTPS site, and never take an item's name", async () => {
    const { deps, logins } = setup();
    await storeBotSecret({
      ...deps,
      scope,
      destination: { name: "bank", origin: SITE, auth: { type: "login" } },
      plaintext: encodeLoginSecret({
        fields: [{ label: "Password", value: "typed", hidden: true }],
      }),
    });
    const id = await listed(deps, [
      item(ITEM, "Bank", [`${SITE}/login`, "https://www.bank.example.test"]),
      item(OTHER, "Plain", ["http://plain.example.test"]),
    ]);
    await mirrorProviderLogins(deps, scope);
    expect(await logins()).toEqual([
      { name: "bank", origin: SITE, title: "bank.example.test", reference: undefined },
      {
        name: "bank-2",
        origin: SITE,
        title: "Bank",
        reference: { v: 1, connection: id, item: ITEM, fields, auto: true },
      },
    ]);
  });

  it("change nothing when the items did not change", async () => {
    const { db, deps } = setup();
    const items = [item(ITEM, "Bank", [SITE])];
    const id = await listed(deps, items);
    await mirrorProviderLogins(deps, scope);
    const saved = db.vaultRows().map((row) => ({ ...row }));
    await relist(deps, id, items);
    await mirrorProviderLogins(deps, scope);
    expect(db.vaultRows()).toEqual(saved);
  });

  it("add no second login for an item while its login can't be read, and try again later", async () => {
    const { db, deps } = setup();
    const items = [item(ITEM, "Bank", [SITE])];
    const id = await listed(deps, items);
    await mirrorProviderLogins(deps, scope);
    const vaultId = db.vaultRows()[0]!.id;
    const load = deps.secretStore.load.bind(deps.secretStore);
    const unreadable = vi
      .spyOn(deps.secretStore, "load")
      .mockImplementation(async (ciphertext, recordId) => {
        if (recordId === vaultId) throw new Error("secret store unavailable");
        return load(ciphertext, recordId);
      });
    await relist(deps, id, [...items, item(OTHER, "Shop", ["https://shop.example.test"])]);
    await expect(mirrorProviderLogins(deps, scope)).rejects.toThrow("secret store unavailable");
    expect(db.vaultRows().map((row) => row.name)).toEqual(["bank"]);
    unreadable.mockRestore();
    await mirrorProviderLogins(deps, scope);
    expect(db.vaultRows().map((row) => row.name)).toEqual(["bank", "shop"]);
  });

  it("write to the vault they started with when the Space switches vaults meanwhile", async () => {
    const { db, deps } = setup();
    await listed(deps, [item(ITEM, "Bank", [SITE])]);
    const overrides = (deps.prisma as unknown as { spaceSettingOverride: { findUnique: Mock } })
      .spaceSettingOverride;
    const read = overrides.findUnique.getMockImplementation()!;
    overrides.findUnique.mockImplementationOnce(async (...args: unknown[]) => {
      const answer = await read(...args);
      db.useOwnVault(scope.spaceId);
      return answer;
    });
    await mirrorProviderLogins(deps, scope);
    expect(db.vaultRows().map((row) => [row.name, row.spaceId])).toEqual([["bank", null]]);
  });

  it("read no login of a vault already in step with every list", async () => {
    const { db, deps } = setup();
    await listed(deps, [item(ITEM, "Bank", [SITE])]);
    await mirrorProviderLogins(deps, scope);
    const load = vi.spyOn(deps.secretStore, "load");
    await mirrorProviderLogins(deps, scope);
    const vaultIds = new Set(db.vaultRows().map((row) => row.id));
    expect(load.mock.calls.filter(([, id]) => vaultIds.has(String(id)))).toEqual([]);
  });

  it("tell the person's open vaults to read again only when a login changed", async () => {
    const { deps, publishSpaceChange } = setup();
    const items = [item(ITEM, "Bank", [SITE])];
    const id = await listed(deps, items);
    await mirrorProviderLogins(deps, scope);
    expect(publishSpaceChange.mock.calls).toEqual([[`vault:${scope.userId}`, "vault"]]);
    await relist(deps, id, items);
    await mirrorProviderLogins(deps, scope);
    expect(publishSpaceChange).toHaveBeenCalledTimes(1);
  });

  it("follow the provider's fields and code on a login a person saved, keeping the rest", async () => {
    const { deps, logins, saveProviderLogin } = setup();
    const id = await listed(deps, [{ ...item(ITEM, "Bank", [SITE]), code: true }]);
    await saveProviderLogin(
      "mine",
      { v: 1, connection: id, item: ITEM, fields: [{ label: "password", hidden: true }] },
      "My Bank",
    );
    await mirrorProviderLogins(deps, scope);
    expect(await logins()).toEqual([
      {
        name: "mine",
        origin: SITE,
        title: "My Bank",
        reference: { v: 1, connection: id, item: ITEM, fields, code: true },
      },
    ]);
  });

  it("go with their item, while a login a person saved stays", async () => {
    const { deps, logins, saveProviderLogin } = setup();
    const id = await listed(deps, [item(ITEM, "Bank", [SITE])]);
    await mirrorProviderLogins(deps, scope);
    await saveProviderLogin("mine", { v: 1, connection: id, item: OTHER, fields }, "Mine");
    await relist(deps, id, []);
    await mirrorProviderLogins(deps, scope);
    expect((await logins()).map((login) => login.name)).toEqual(["mine"]);
  });

  it("go with their connection, and stay while it is only unpaired", async () => {
    const { deps, logins } = setup();
    const id = await listed(deps, [item(ITEM, "Bank", [SITE])]);
    await mirrorProviderLogins(deps, scope);
    const connection = (await loadConnection(deps, scope.userId, id))!;
    await saveConnection(deps, scope, { ...connection, revokedAt: new Date().toISOString() });
    await mirrorProviderLogins(deps, scope);
    expect((await logins()).map((login) => login.name)).toEqual(["bank"]);
    await deleteProviderRows(deps, scope.userId, [connectionKind(id), catalogKind(id)]);
    await mirrorProviderLogins(deps, scope);
    expect(await logins()).toEqual([]);
  });

  it("remove only the login they read, not one saved under its name meanwhile", async () => {
    const { db, deps } = setup();
    const id = await listed(deps, [item(ITEM, "Bank", [SITE])]);
    await mirrorProviderLogins(deps, scope);
    await relist(deps, id, []);
    const table = deps.prisma.vaultCredential as unknown as {
      findMany: (args: unknown) => Promise<unknown>;
    };
    const read = table.findMany;
    table.findMany = async (args) => {
      table.findMany = read;
      const rows = await read(args);
      // The person replaced the login while the mirror was reading the vault.
      db.vaultRows()[0]!.ciphertext = "saved-meanwhile";
      return rows;
    };
    await mirrorProviderLogins(deps, scope);
    expect(db.vaultRows().map((row) => row.ciphertext)).toEqual(["saved-meanwhile"]);
  });

  it("update only the login they read, not one saved under its name meanwhile", async () => {
    const { db, deps } = setup();
    const id = await listed(deps, [item(ITEM, "Bank", [SITE])]);
    await mirrorProviderLogins(deps, scope);
    await relist(deps, id, [{ ...item(ITEM, "Bank", [SITE]), code: true }]);
    const table = deps.prisma.vaultCredential as unknown as {
      findMany: (args: unknown) => Promise<unknown>;
    };
    const read = table.findMany;
    table.findMany = async (args) => {
      table.findMany = read;
      const rows = await read(args);
      // The person saved the login again while the mirror was reading the vault.
      db.vaultRows()[0]!.ciphertext = "saved-meanwhile";
      return rows;
    };
    await mirrorProviderLogins(deps, scope);
    expect(db.vaultRows().map((row) => row.ciphertext)).toEqual(["saved-meanwhile"]);
  });

  it("save nothing once the mirror has lost its lease", async () => {
    const { db, deps } = setup();
    await listed(deps, [item(ITEM, "Bank", [SITE])]);
    const raw = (deps.prisma as unknown as { $queryRaw: Mock }).$queryRaw;
    const answer = raw.getMockImplementation()!;
    // Another process holds the lease by the time the mirror writes.
    raw.mockImplementation(async (sql: TemplateStringsArray, ...values: unknown[]) =>
      sql.join("").includes("FOR SHARE") ? [] : answer(sql, ...values),
    );
    await expect(mirrorProviderLogins(deps, scope)).rejects.toThrow("Lost the lease");
    expect(db.vaultRows()).toEqual([]);
    expect(db.secretRows().filter((row) => row.kind.startsWith(mirrorKind(null)))).toEqual([]);
  });

  it("apply the newest lists after waiting for another mirror of the vault", async () => {
    const { deps, logins } = setup();
    const id = await listed(deps, [item(ITEM, "Bank", [SITE])]);
    const table = deps.prisma.secret as unknown as {
      findFirst: (args: { where: { kind: string } }) => Promise<unknown>;
    };
    const read = table.findFirst;
    table.findFirst = async (args) => {
      if (args.where.kind.startsWith(mirrorKind(null))) {
        table.findFirst = read;
        // A newer list is saved and mirrored while this mirror holds the older one.
        await relist(deps, id, [item(ITEM, "Bank", [SITE]), item(OTHER, "Shop", [SITE])]);
        await mirrorProviderLogins(deps, scope);
      }
      return read(args);
    };
    await mirrorProviderLogins(deps, scope);
    expect((await logins()).map((login) => login.title)).toEqual(["Bank", "Shop"]);
  });

  it("notify open vaults even when the disconnected provider had no logins", async () => {
    const { deps, publishSpaceChange } = setup();
    const id = await listed(deps, []);
    await deleteProviderRows(deps, scope.userId, [connectionKind(id), catalogKind(id)]);
    await forgetConnectionLogins(deps, scope, id);
    expect(publishSpaceChange.mock.calls).toEqual([[`vault:${scope.userId}`, "vault"]]);
  });

  it("are removed from the vault on disconnect, so a new connection makes no copies", async () => {
    const remote = infisicalFake();
    const store = new InfisicalSecretStore(remote.options);
    closers.push(() => store.close());
    const { deps, logins, saveProviderLogin } = setup(store);
    const items = [item(ITEM, "Bank", [SITE])];
    const first = await listed(deps, items);
    await mirrorProviderLogins(deps, scope);
    await saveProviderLogin("mine", { v: 1, connection: first, item: ITEM, fields }, "Mine");
    const pending = (await loadConnection(deps, scope.userId, first))!;
    await deleteProviderRows(deps, scope.userId, [connectionKind(first), catalogKind(first)]);
    // Neither outcome of a late refresh may restore a disconnected vault's catalog.
    const retained = new Set(remote.values.keys());
    await expect(saveCatalog(deps, scope, pending, items, lease)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(saveCatalogFailure(deps, scope, pending, lease)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(new Set(remote.values.keys())).toEqual(retained);
    await forgetConnectionLogins(deps, scope, first);
    expect((await logins()).map((login) => login.name)).toEqual(["mine"]);
    const second = await listed(deps, items);
    await mirrorProviderLogins(deps, scope);
    expect((await logins()).map((login) => [login.name, login.reference?.connection])).toEqual([
      ["bank", second],
      ["mine", first],
    ]);
  });
});

describe("refreshing provider logins before a list", () => {
  it("asks the provider when its list is stale, and keeps the saved list when it fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { deps, logins } = setup();
    const { provider } = await connected(deps, [item(ITEM, "Bank", [SITE])]);
    await refreshProviderLogins(deps, scope);
    expect(provider.control.requests).toBe(1);
    expect((await logins()).map((login) => login.name)).toEqual(["bank"]);
    // Current: not asked again.
    await refreshProviderLogins(deps, scope);
    expect(provider.control.requests).toBe(1);
    vi.setSystemTime(Date.now() + PROVIDER_CATALOG_FRESH_MS);
    provider.control.behavior = "unavailable";
    await refreshProviderLogins(deps, scope);
    expect(provider.control.requests).toBe(2);
    expect((await logins()).map((login) => login.name)).toEqual(["bank"]);
    // A provider that just failed is not asked on every read, by any process.
    vi.resetModules();
    const another = await import("./provider-logins-sync.js");
    await another.refreshProviderLogins(deps, scope);
    expect(provider.control.requests).toBe(2);
  });

  it("keeps the logins of a provider that has not answered since it was paired", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { deps, logins } = setup();
    const { id, provider } = await connected(deps, []);
    await saveCatalog(
      deps,
      scope,
      (await loadConnection(deps, scope.userId, id))!,
      [item(ITEM, "Bank", [SITE])],
      lease,
    );
    await mirrorProviderLogins(deps, scope);
    // Paired again: what it listed under the old key is gone until it answers.
    const before = (await loadConnection(deps, scope.userId, id))!;
    await saveConnection(deps, scope, { ...before, key: randomBytes(32).toString("base64url") });
    await refreshProviderLogins(deps, scope);
    await refreshProviderLogins(deps, scope);
    expect(provider.control.requests).toBe(1);
    expect((await logins()).map((login) => login.name)).toEqual(["bank"]);
  });

  it("doesn't use a list the provider gave under its key from before it was paired again", async () => {
    const { deps, logins } = setup();
    const { id, provider } = await connected(deps, [item(ITEM, "Bank", [SITE])]);
    const before = (await loadConnection(deps, scope.userId, id))!;
    await saveConnection(deps, scope, { ...before, key: randomBytes(32).toString("base64url") });
    // A read started before the pairing finishes after it.
    await saveCatalog(deps, scope, before, [item(ITEM, "Bank", [SITE])], lease);
    await refreshProviderLogins(deps, scope);
    expect(provider.control.requests).toBe(1);
    expect(await logins()).toEqual([]);
  });

  it("tells the person's open vaults to read again once the provider's list is saved", async () => {
    const { deps, publishSpaceChange } = setup();
    const { provider } = await connected(deps, []);
    await refreshProviderLogins(deps, scope);
    expect(provider.control.requests).toBe(1);
    expect(publishSpaceChange.mock.calls).toEqual([[`vault:${scope.userId}`, "vault"]]);
  });

  it("asks once for reads at the same time", async () => {
    const { deps, logins } = setup();
    const { provider } = await connected(deps, [item(ITEM, "Bank", [SITE])]);
    await Promise.all([refreshProviderLogins(deps, scope), refreshProviderLogins(deps, scope)]);
    expect(provider.control.requests).toBe(1);
    expect((await logins()).map((login) => login.name)).toEqual(["bank"]);
  });
});
