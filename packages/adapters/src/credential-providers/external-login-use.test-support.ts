import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient, SpaceKeyRecord } from "@rakazo/db";
import { ContentKeyRing, encryptText, LocalKeyProvider } from "@rakazo/db";
import { vi } from "vitest";
import { fakeDatabase } from "../secrets/bot-secrets.test-support.js";
import {
  canonicalRequest,
  sealProviderPayload,
  signProviderRequest,
  signProviderResponse,
} from "./external-credentials.js";

// Offline stand-ins for the secrets table and for a credential provider that speaks the real
// protocol, so the client, the stored rows and the fill run their real code.

type SecretRow = {
  id: string;
  userId: string;
  spaceId: string | null;
  kind: string;
  ciphertext: string;
  createdAt: Date;
};

function matchesSecret(row: SecretRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    const field = row[key as keyof SecretRow];
    if (value && typeof value === "object") {
      const filter = value as { startsWith?: string; in?: unknown[] };
      if (filter.startsWith !== undefined) return String(field).startsWith(filter.startsWith);
      if (filter.in !== undefined) return filter.in.includes(field);
    }
    return field === value;
  });
}

export function secretTable() {
  let rows: SecretRow[] = [];
  let tick = 0;
  return {
    rows: () => rows,
    table: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const found = rows.filter((row) => matchesSecret(row, where));
        return found.at(-1) ?? null;
      }),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter((row) => matchesSecret(row, where)),
      ),
      create: vi.fn(async ({ data }: { data: Omit<SecretRow, "createdAt"> }) => {
        rows.push({ ...data, createdAt: new Date(Date.UTC(2026, 9, 1) + ++tick) });
      }),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const before = rows.length;
        rows = rows.filter((row) => !matchesSecret(row, where));
        return { count: before - rows.length };
      }),
      count: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          rows.filter((row) => matchesSecret(row, where)).length,
      ),
    },
  };
}

export type ProviderBot = {
  id: string;
  userId: string;
  spaceId: string;
  computerId: string | null;
  disabledBuiltinTools: string[];
  archivedAt: null;
  computer: {
    id: string;
    kind: string;
    scope: string;
    homeRevision: string;
    homeRevisionAt?: Date | null;
    runningSince: Date | null;
  } | null;
};

/** The vault table of bot-secrets' tests, plus secrets, one bot, effects and members. */
export function providerDatabase(options: { members?: number } = {}) {
  const vault = fakeDatabase();
  const secrets = secretTable();
  const state = {
    bot: undefined as ProviderBot | undefined,
    codeEffects: 0,
    members: options.members ?? 1,
  };
  const client = vault.prisma as unknown as Record<string, unknown>;
  const vaultTable = client.vaultCredential as Record<string, unknown>;
  vaultTable.findUnique = vi.fn(
    async ({ where }: { where: { id: string } }) =>
      vault.rows().find((row) => row.id === where.id) ?? null,
  );
  client.secret = secrets.table;
  client.bot = {
    findFirst: vi.fn(async ({ where }: { where: { id: string; userId?: string } }) =>
      state.bot && state.bot.id === where.id && (!where.userId || where.userId === state.bot.userId)
        ? state.bot
        : null,
    ),
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
      state.bot && state.bot.id === where.id ? state.bot : null,
    ),
  };
  client.externalEffect = {
    count: vi.fn(async () => state.codeEffects),
    findMany: vi.fn(async () => []),
    findUnique: vi.fn(async () => null),
    updateMany: vi.fn(async () => ({ count: 1 })),
  };
  client.run = { findUnique: vi.fn(async () => ({ status: "running" })) };
  client.spaceMember = { count: vi.fn(async () => state.members) };
  return {
    prisma: client as unknown as PrismaClient,
    vaultRows: vault.rows,
    useOwnVault: vault.useOwnVault,
    secretRows: secrets.rows,
    state,
  };
}

/**
 * Moves every vault value under its vault's own key, as `content-encryption migrate` does, and
 * gives each client the key ring that opens them.
 */
export async function sealVaultValues(
  db: ReturnType<typeof providerDatabase>,
  secretStore: Pick<SecretStore, "load">,
  clients: object[],
) {
  const keys: SpaceKeyRecord[] = [];
  const ring = new ContentKeyRing(
    new LocalKeyProvider([{ id: "test", key: randomBytes(32) }]),
    {
      forSpace: async (spaceId) => keys.filter((key) => key.spaceId === spaceId),
      byId: async (id) => keys.find((key) => key.id === id),
      insert: async (record) => {
        keys.push(record);
        return record;
      },
      rowContext: async () => undefined,
      sampleByMasterKey: async () => [],
    },
    { encryptWrites: true },
  );
  for (const client of clients) Object.assign(client, { $contentEncryption: () => ({ ring }) });
  for (const row of db.vaultRows()) {
    const plaintext = await secretStore.load(row.ciphertext, row.id);
    const key = await ring.current(row.spaceId ? `vault:${row.spaceId}` : `user:${row.userId}`);
    const location = { table: "vault_credentials", column: "ciphertext", rowId: row.id };
    row.ciphertext = encryptText(key, { ...location, owner: row.userId }, plaintext);
  }
}

export type ProviderBehavior =
  | "ok"
  | "refused"
  | "unavailable"
  | "rate_limited"
  | "bad_signature"
  | "wrong_fields"
  | "wrong_item"
  | "garbled"
  | "other_case"
  | "expired"
  | "hang";

/**
 * A credential provider on 127.0.0.1 that checks each request's signature like a real one and
 * answers a fill with `fields` and a code request with `code`. `behavior` makes it fail in one of
 * the ways a client must refuse.
 */
export async function fakeCredentialProvider(input: {
  key: Buffer;
  connectionId: string;
  userId: string;
  fields: Array<{ label: string; value: string; hidden: boolean }>;
  catalog?: unknown[];
  code?: string;
}) {
  const control = {
    behavior: "ok" as ProviderBehavior,
    fills: 0,
    codes: 0,
    requests: 0,
    /** Runs while a request is in flight, before the provider answers. */
    onRequest: undefined as (() => void) | undefined,
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      control.requests += 1;
      control.onRequest?.();
      if (control.behavior === "hang") return;
      const body = Buffer.concat(chunks).toString("utf8");
      const nonce = String(request.headers["x-ecp-nonce"] ?? "");
      const ts = String(request.headers["x-ecp-ts"] ?? "");
      const path = request.url ?? "";
      const expected = signProviderRequest(
        input.key,
        canonicalRequest(request.method ?? "", path, ts, nonce, body),
      );
      if (
        request.headers["x-ecp-connection"] !== input.connectionId ||
        request.headers["x-ecp-sig"] !== expected
      ) {
        response.writeHead(401);
        response.end('{"error":"unauthorized"}');
        return;
      }
      const reply = (status: number, text: string, key = input.key) => {
        response.writeHead(status, {
          "content-type": "application/json",
          "x-ecp-sig": signProviderResponse(key, nonce, status, text),
        });
        response.end(text);
      };
      const constant = {
        refused: [403, '{"error":"not_available"}'],
        unavailable: [503, '{"error":"unavailable"}'],
        rate_limited: [429, '{"error":"rate_limited"}'],
      } as const;
      if (control.behavior in constant) {
        const [status, text] = constant[control.behavior as keyof typeof constant];
        reply(status, text);
        return;
      }
      let kind: "catalog" | "fill" | "code" = "catalog";
      let itemId = "";
      let origin = "";
      let plaintext = JSON.stringify({ items: input.catalog ?? [] });
      if (path === "/v1/fill") {
        control.fills += 1;
        const asked = JSON.parse(body) as { itemId: string; origin: string; requestId: string };
        kind = "fill";
        itemId = asked.itemId;
        origin = asked.origin;
        const fields =
          control.behavior === "wrong_fields"
            ? input.fields.map((field) => ({ ...field, label: `${field.label} 2` }))
            : control.behavior === "other_case"
              ? input.fields.map((field) => ({ ...field, label: field.label.toLowerCase() }))
              : input.fields;
        plaintext = JSON.stringify({
          fields,
          itemId: control.behavior === "wrong_item" ? "z".repeat(26) : asked.itemId,
          origin: asked.origin,
          requestId: asked.requestId,
        });
      }
      if (path === "/v1/code") {
        control.codes += 1;
        const asked = JSON.parse(body) as { itemId: string; origin: string; requestId: string };
        kind = "code";
        itemId = asked.itemId;
        origin = asked.origin;
        plaintext = JSON.stringify({
          code: input.code ?? "000000",
          itemId: control.behavior === "wrong_item" ? "z".repeat(26) : asked.itemId,
          origin: asked.origin,
          requestId: asked.requestId,
          validUntil: control.behavior === "expired" ? Date.now() - 1 : Date.now() + 30_000,
        });
      }
      const payload =
        control.behavior === "garbled"
          ? "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
          : sealProviderPayload(
              input.key,
              { kind, connectionId: input.connectionId, itemId, origin, nonce },
              plaintext,
            );
      reply(
        200,
        JSON.stringify({
          connectionId: input.connectionId,
          nonce,
          payload,
          status: "ok",
          userId: input.userId,
          v: 1,
        }),
        control.behavior === "bad_signature" ? Buffer.alloc(32, 1) : input.key,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    control,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
