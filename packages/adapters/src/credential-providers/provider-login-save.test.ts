import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parseExternalLoginReference } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { createConnection, saveCatalog } from "./credential-provider-store.js";
import {
  CredentialProviderError,
  sealProviderPayload,
  signProviderResponse,
} from "./external-credentials.js";
import { providerDatabase } from "./external-login-use.test-support.js";
import { providerLoginSaver } from "./provider-login-save.js";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of closers.splice(0)) await close();
});

async function fakeSaveServer(opts: {
  connectionId: string;
  userId: string;
  key: Buffer;
  behavior: "ok" | "refused" | "unavailable";
  itemId?: string;
}) {
  let calls = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      calls += 1;
      const nonce = String(request.headers["x-ecp-nonce"] ?? "");
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        origin: string;
        requestId: string;
      };
      const reply = (status: number, text: string) => {
        response.writeHead(status, {
          "content-type": "application/json",
          "x-ecp-sig": signProviderResponse(opts.key, nonce, status, text),
        });
        response.end(text);
      };
      if (opts.behavior === "refused") {
        reply(403, '{"error":"not_available"}');
        return;
      }
      if (opts.behavior === "unavailable") {
        reply(503, '{"error":"unavailable"}');
        return;
      }
      const payload = sealProviderPayload(
        opts.key,
        {
          kind: "save",
          connectionId: opts.connectionId,
          itemId: "",
          origin: body.origin,
          nonce,
        },
        JSON.stringify({ itemId: opts.itemId ?? "saved_item_1", requestId: body.requestId }),
      );
      reply(
        200,
        JSON.stringify({
          connectionId: opts.connectionId,
          nonce,
          payload,
          status: "ok",
          userId: opts.userId,
          v: 1,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  closers.push(close);
  return {
    origin: `http://127.0.0.1:${port}`,
    calls: () => calls,
  };
}

describe("providerLoginSaver", () => {
  const scope = { userId: "user_1", spaceId: "space_1" };
  const run = { id: "run_1", userId: scope.userId, botId: "bot_shop" };
  const login = {
    origin: "https://shop.example.test",
    title: "Shop",
    fields: [
      { label: "username", value: "shopper", hidden: false },
      { label: "password", value: "s3cr3t", hidden: true },
    ],
  };

  async function seedProvider(
    deps: {
      prisma: ReturnType<typeof providerDatabase>["prisma"];
      secretStore: EncryptedSecretStore;
    },
    id: string,
    origin: string,
    key: Buffer,
    saves: boolean,
  ) {
    const connection = {
      v: 1 as const,
      id,
      label: id,
      origin,
      key: key.toString("base64url"),
      createdAt: "2026-12-09T00:00:00.000Z",
    };
    await createConnection(deps, scope, connection, 10);
    await saveCatalog(deps, scope, connection, [], { key: "test", fence: 1 }, saves);
  }

  it("falls through to the next paired provider when the first refuses (403)", async () => {
    const db = providerDatabase();
    const secretStore = new EncryptedSecretStore("test-only-encryption-key");
    const deps = { prisma: db.prisma, secretStore };
    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    const first = await fakeSaveServer({
      connectionId: "conn_1",
      userId: scope.userId,
      key: key1,
      behavior: "refused",
    });
    const second = await fakeSaveServer({
      connectionId: "conn_2",
      userId: scope.userId,
      key: key2,
      behavior: "ok",
      itemId: "shop__uuid123",
    });
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", `${first.origin} ${second.origin}`);
    await seedProvider(deps, "conn_1", first.origin, key1, true);
    await seedProvider(deps, "conn_2", second.origin, key2, true);

    const saver = await providerLoginSaver(deps, run, new AbortController().signal);
    expect(saver).toBeDefined();
    const encoded = await saver!(login);
    expect(parseExternalLoginReference(encoded)).toEqual({
      v: 1,
      connection: "conn_2",
      item: "shop__uuid123",
      fields: [
        { label: "username", hidden: false },
        { label: "password", hidden: true },
      ],
    });
    expect(first.calls()).toBe(1);
    expect(second.calls()).toBe(1);
  });

  it("stops immediately without calling the next provider when the first is unavailable", async () => {
    const db = providerDatabase();
    const secretStore = new EncryptedSecretStore("test-only-encryption-key");
    const deps = { prisma: db.prisma, secretStore };
    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    const first = await fakeSaveServer({
      connectionId: "conn_1",
      userId: scope.userId,
      key: key1,
      behavior: "unavailable",
    });
    const second = await fakeSaveServer({
      connectionId: "conn_2",
      userId: scope.userId,
      key: key2,
      behavior: "ok",
    });
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", `${first.origin} ${second.origin}`);
    await seedProvider(deps, "conn_1", first.origin, key1, true);
    await seedProvider(deps, "conn_2", second.origin, key2, true);

    const saver = await providerLoginSaver(deps, run, new AbortController().signal);
    await expect(saver!(login)).rejects.toEqual(new CredentialProviderError("unavailable"));
    expect(first.calls()).toBe(1);
    expect(second.calls()).toBe(0);
  });

  it("throws refused when every paired provider with saves refuses", async () => {
    const db = providerDatabase();
    const secretStore = new EncryptedSecretStore("test-only-encryption-key");
    const deps = { prisma: db.prisma, secretStore };
    const key1 = randomBytes(32);
    const first = await fakeSaveServer({
      connectionId: "conn_1",
      userId: scope.userId,
      key: key1,
      behavior: "refused",
    });
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", first.origin);
    await seedProvider(deps, "conn_1", first.origin, key1, true);

    const saver = await providerLoginSaver(deps, run, new AbortController().signal);
    await expect(saver!(login)).rejects.toEqual(new CredentialProviderError("refused"));
  });

  it("returns undefined when no paired provider takes new logins", async () => {
    const db = providerDatabase();
    const secretStore = new EncryptedSecretStore("test-only-encryption-key");
    const deps = { prisma: db.prisma, secretStore };
    const key1 = randomBytes(32);
    const first = await fakeSaveServer({
      connectionId: "conn_1",
      userId: scope.userId,
      key: key1,
      behavior: "ok",
    });
    vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", first.origin);
    await seedProvider(deps, "conn_1", first.origin, key1, false);

    await expect(
      providerLoginSaver(deps, run, new AbortController().signal),
    ).resolves.toBeUndefined();
  });
});
