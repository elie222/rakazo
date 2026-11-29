import { randomBytes } from "node:crypto";
import type { ExternalLoginReference, ProviderCatalogItem } from "@rakazo/contracts";
import { encodeExternalLoginReference, encodeLoginSecret } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listVaultItems, storeBotSecret } from "../secrets/bot-secrets.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { saveCatalog, saveConnection } from "./credential-provider-store.js";
import { findProviderLogin } from "./external-login-use.js";
import { fakeCredentialProvider, providerDatabase } from "./external-login-use.test-support.js";
import {
  mirrorProviderLogins,
  PROVIDER_CATALOG_FRESH_MS,
  refreshProviderLogins,
} from "./provider-logins-sync.js";

const SITE = "https://tavor.example.test";
const ITEM = "bxatl15s3iofy90u07pklaqyun";
const OTHER = "c".repeat(26);
const scope = { userId: "user_a", spaceId: "space-1" };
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

function setup() {
  const db = providerDatabase();
  const deps = { prisma: db.prisma, secretStore: new EncryptedSecretStore("test-only-key") };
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
  return { db, deps, logins, saveProviderLogin };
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
  await saveConnection(deps, scope, {
    id,
    v: 1,
    label: "Home",
    origin: provider.origin,
    createdAt: new Date().toISOString(),
    strict: true,
    key: key.toString("base64url"),
  });
  return { id, provider };
}

describe("provider logins mirrored from the provider's items", () => {
  it("are made for each item with an HTTPS site, ask first, and never take an item's name", async () => {
    const { deps, logins } = setup();
    await storeBotSecret({
      ...deps,
      scope,
      destination: { name: "tavor", origin: SITE, auth: { type: "login" } },
      plaintext: encodeLoginSecret({
        fields: [{ label: "Password", value: "typed", hidden: true }],
      }),
    });
    await mirrorProviderLogins(deps, scope, "conn-1", [
      item(ITEM, "Tavor", [`${SITE}/login`, "https://www.tavor.example.test"]),
      item(OTHER, "Plain", ["http://plain.example.test"]),
    ]);
    const after = await logins();
    expect(after).toEqual([
      { name: "tavor", origin: SITE, title: "tavor.example.test", reference: undefined },
      {
        name: "tavor-2",
        origin: SITE,
        title: "Tavor",
        reference: {
          v: 1,
          connection: "conn-1",
          item: ITEM,
          fields,
          fillWithoutAsking: false,
          auto: true,
        },
      },
    ]);
  });

  it("change nothing when the items did not change", async () => {
    const { db, deps } = setup();
    const items = [item(ITEM, "Tavor", [SITE])];
    await mirrorProviderLogins(deps, scope, "conn-1", items);
    const saved = db.vaultRows().map((row) => ({ ...row }));
    await mirrorProviderLogins(deps, scope, "conn-1", items);
    expect(db.vaultRows()).toEqual(saved);
  });

  it("follow the provider's fields and code on a login a person saved, keeping the rest", async () => {
    const { deps, logins, saveProviderLogin } = setup();
    await saveProviderLogin(
      "mine",
      {
        v: 1,
        connection: "conn-1",
        item: ITEM,
        fields: [{ label: "password", hidden: true }],
        fillWithoutAsking: true,
      },
      "My Tavor",
    );
    await mirrorProviderLogins(deps, scope, "conn-1", [
      { ...item(ITEM, "Tavor", [SITE]), code: true },
    ]);
    expect(await logins()).toEqual([
      {
        name: "mine",
        origin: SITE,
        title: "My Tavor",
        reference: {
          v: 1,
          connection: "conn-1",
          item: ITEM,
          fields,
          fillWithoutAsking: true,
          code: true,
        },
      },
    ]);
  });

  it("go with their item, while a login a person saved stays", async () => {
    const { deps, logins, saveProviderLogin } = setup();
    await mirrorProviderLogins(deps, scope, "conn-1", [item(ITEM, "Tavor", [SITE])]);
    const mine = {
      v: 1 as const,
      connection: "conn-1",
      item: OTHER,
      fields,
      fillWithoutAsking: false,
    };
    await saveProviderLogin("mine", mine, "Mine");
    await mirrorProviderLogins(deps, scope, "conn-1", []);
    expect((await logins()).map((login) => login.name)).toEqual(["mine"]);
  });

  it("leave another connection's logins alone", async () => {
    const { deps, logins } = setup();
    await mirrorProviderLogins(deps, scope, "conn-1", [item(ITEM, "Tavor", [SITE])]);
    await mirrorProviderLogins(deps, scope, "conn-2", []);
    expect((await logins()).map((login) => login.name)).toEqual(["tavor"]);
  });
});

describe("refreshing provider logins before a list", () => {
  it("asks the provider when its list is stale, and keeps the saved list when it fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { deps, logins } = setup();
    const { provider } = await connected(deps, [item(ITEM, "Tavor", [SITE])]);
    await refreshProviderLogins(deps, scope);
    expect(provider.control.requests).toBe(1);
    expect((await logins()).map((login) => login.name)).toEqual(["tavor"]);
    // Current: not asked again.
    await refreshProviderLogins(deps, scope);
    expect(provider.control.requests).toBe(1);
    vi.setSystemTime(Date.now() + PROVIDER_CATALOG_FRESH_MS);
    provider.control.behavior = "unavailable";
    await refreshProviderLogins(deps, scope);
    expect(provider.control.requests).toBe(2);
    expect((await logins()).map((login) => login.name)).toEqual(["tavor"]);
    // A provider that just failed is not asked on every read.
    await refreshProviderLogins(deps, scope);
    expect(provider.control.requests).toBe(2);
  });

  it("asks once for reads at the same time", async () => {
    const { deps, logins } = setup();
    const { provider } = await connected(deps, [item(ITEM, "Tavor", [SITE])]);
    await Promise.all([refreshProviderLogins(deps, scope), refreshProviderLogins(deps, scope)]);
    expect(provider.control.requests).toBe(1);
    expect((await logins()).map((login) => login.name)).toEqual(["tavor"]);
  });

  it("doesn't ask a strict provider for a bot that is not a login bot, but mirrors its saved list", async () => {
    const { deps, logins } = setup();
    const { id, provider } = await connected(deps, []);
    await saveCatalog(deps, scope, id, [item(ITEM, "Tavor", [SITE])]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + PROVIDER_CATALOG_FRESH_MS);
    await refreshProviderLogins(deps, scope, { botId: "bot-1" });
    expect(provider.control.requests).toBe(0);
    expect((await logins()).map((login) => login.name)).toEqual(["tavor"]);
  });
});
