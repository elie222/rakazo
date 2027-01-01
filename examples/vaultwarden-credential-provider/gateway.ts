// Self-hosted Vaultwarden / Bitwarden external credential provider for Rakazo (ecp1).
// Speaks docs/external-credentials.md over a paired, encrypted channel and delegates vault
// operations to ./bw.ts. Node 24 runs it directly: `node gateway.ts serve`.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual, parseArgs } from "node:util";
import type { BwItem, Field, GatewayConfig } from "./bw.ts";
import {
  buildBwLoginPayload,
  buildCatalog,
  canReadItem,
  extractFields,
  findSaveRule,
  generateTotp,
  ID,
  maybeSyncAccount,
  namespaceItemId,
  parseBwJson,
  parseTotpSpec,
  readConfig,
  ruleAllowsBot,
  ruleAllowsSite,
  runBw,
  siteOrigin,
  splitItemId,
  VW_ITEM_ID,
  verifyAccountServer,
} from "./bw.ts";
import type { Profile } from "./share.ts";
import {
  activeProfile,
  collectionChoices,
  parseGrant,
  profileCommands,
  readOnlyConfig,
  sharedCollections,
} from "./share.ts";

type Pairing = { connectionId: string; userId: string; key: string; profile?: Profile };
type Answer = { status: number; body: Record<string, unknown>; audit: Record<string, unknown> };

const SKEW_MS = 60_000;
const BODY_MAX_BYTES = 16 * 1024;
const ANSWER_MAX_BYTES = 64 * 1024;
const CATALOG_MAX_ITEMS = 500;
const FILLS_PER_MINUTE = 30;
const MAX_TRACKED_BOTS = 1024;
const RUN_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

const ERRORS = {
  400: "bad_request",
  401: "unauthorized",
  403: "not_available",
  404: "not_found",
  413: "bad_request",
  429: "rate_limited",
  503: "unavailable",
} as const;

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: path.join(import.meta.dirname, "config.json") },
    pairing: { type: "string", default: path.join(import.meta.dirname, "pairing.json") },
    replay: { type: "string", default: "" },
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8787" },
    bw: { type: "string", default: "bw" },
    "sync-interval": { type: "string", default: "300" },
  },
});

const syncIntervalMs = Math.max(0, Number(options["sync-interval"]) || 0) * 1000;

/** The accounts `serve` checked; rules apply live, an account change waits for a restart. */
let verifiedAccounts = "";

// Protocol (ecp1): HKDF-SHA256 keys, HMAC-signed requests and answers, AES-256-GCM payloads.

const hkdf = (key: Buffer, salt: Buffer, info: string) =>
  Buffer.from(hkdfSync("sha256", key, salt, info, 32));
const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmacHex = (key: Buffer, text: string) => createHmac("sha256", key).update(text).digest("hex");

function decodeBase64Url(text: string): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  const bytes = Buffer.from(text, "base64url");
  return bytes.toString("base64url") === text ? bytes : undefined;
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function seal(key: Buffer, aad: string[], nonce: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", hkdf(key, nonce, "ecp1 enc"), iv);
  cipher.setAAD(Buffer.from(aad.join("\n")));
  const sealed = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString("base64url");
}

function openSaved(key: Buffer, aad: string[], nonce: Buffer, sealed: string): string | undefined {
  const bytes = decodeBase64Url(sealed);
  if (!bytes || bytes.length < 12 + 16) return undefined;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      hkdf(key, nonce, "ecp1 save"),
      bytes.subarray(0, 12),
    );
    decipher.setAAD(Buffer.from(aad.join("\n")));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    const plain = [decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()];
    return Buffer.concat(plain).toString("utf8");
  } catch {
    return undefined;
  }
}

function writeAtomic(filePath: string, content: string) {
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tempPath, content, { mode: 0o600, flag: "wx" });
  try {
    renameSync(tempPath, filePath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
  chmodSync(filePath, 0o600);
}

function readPairing(): Pairing | undefined {
  if (!existsSync(options.pairing)) return undefined;
  return JSON.parse(readFileSync(options.pairing, "utf8")) as Pairing;
}

function fitting<T>(items: T[], envelopeBytes: number, saves: boolean): T[] {
  const payloadBytes = (plaintext: number) => Math.ceil(((plaintext + 28) * 4) / 3);
  let plaintext = JSON.stringify({ items: [], ...(saves && { saves: true }) }).length;
  let count = 0;
  for (const item of items.slice(0, CATALOG_MAX_ITEMS)) {
    const next = plaintext + Buffer.byteLength(JSON.stringify(item)) + (count ? 1 : 0);
    if (envelopeBytes + payloadBytes(next) > ANSWER_MAX_BYTES) break;
    plaintext = next;
    count += 1;
  }
  return items.slice(0, count);
}

// Replay protection & per-bot rate limiting.

const seenNonces = new Map<string, number>();
const startedAt = Date.now();
let persistedFloor = 0;
let highestAcceptedTs = startedAt;
if (options.replay && existsSync(options.replay)) {
  try {
    const saved = JSON.parse(readFileSync(options.replay, "utf8")) as { lastTs?: number };
    if (typeof saved.lastTs === "number" && Number.isFinite(saved.lastTs)) {
      persistedFloor = saved.lastTs;
      highestAcceptedTs = Math.max(highestAcceptedTs, saved.lastTs);
    }
  } catch {
    // Fall back to the in-memory bounds if the replay file cannot be read.
  }
}

function recordAcceptedTimestamp(ts: number) {
  if (ts <= highestAcceptedTs) return;
  highestAcceptedTs = ts;
  // A request the next run could not refuse as a replay is refused now instead.
  if (options.replay) writeAtomic(options.replay, JSON.stringify({ lastTs: highestAcceptedTs }));
}

const botFillTimestamps = new Map<string, number[]>();

function checkBotRateLimit(botId: string, now: number): boolean {
  const cutoff = now - 60_000;
  const existing = (botFillTimestamps.get(botId) ?? []).filter((at) => at > cutoff);
  if (existing.length >= FILLS_PER_MINUTE) {
    botFillTimestamps.set(botId, existing);
    return false;
  }
  existing.push(now);
  botFillTimestamps.set(botId, existing);
  if (botFillTimestamps.size > MAX_TRACKED_BOTS) {
    for (const [key, list] of botFillTimestamps) {
      const kept = list.filter((at) => at > cutoff);
      if (!kept.length) botFillTimestamps.delete(key);
      else botFillTimestamps.set(key, kept);
    }
  }
  return true;
}

function authenticate(
  request: IncomingMessage,
  pathname: string,
  body: Buffer,
  pairing: Pairing | undefined,
): { key: Buffer; nonce: string; ts: number } | undefined {
  const header = (name: string) => {
    const value = request.headers[name];
    return typeof value === "string" ? value : "";
  };
  const ts = header("x-ecp-ts");
  const nonce = header("x-ecp-nonce");
  const time = Number(ts);
  const now = Date.now();
  if (!pairing || header("x-ecp-connection") !== pairing.connectionId) return undefined;
  if (!/^[1-9][0-9]{0,15}$/.test(ts) || Math.abs(now - time) > SKEW_MS) return undefined;
  // Nothing signed before this process started, and nothing at or before a timestamp a previous
  // run already accepted: its nonces are gone, so the timestamp is the only thing left to check.
  if (time < startedAt || time <= persistedFloor) return undefined;
  if (decodeBase64Url(nonce)?.length !== 16) return undefined;
  const key = Buffer.from(pairing.key, "base64url");
  const canonical = ["req", request.method, pathname, ts, nonce, sha256Hex(body)].join("\n");
  if (!sameText(header("x-ecp-sig"), hmacHex(hkdf(key, Buffer.alloc(0), "ecp1 req"), canonical)))
    return undefined;
  for (const [seen, expires] of seenNonces) if (expires < now) seenNonces.delete(seen);
  if (seenNonces.has(nonce)) return undefined;
  seenNonces.set(nonce, time + SKEW_MS);
  recordAcceptedTimestamp(time);
  return { key, nonce, ts: time };
}

type FillRequest = Record<"requestId" | "userId" | "botId" | "runId" | "itemId" | "origin", string>;
type SaveRequest = Record<"botId" | "login" | "origin" | "requestId" | "runId" | "userId", string>;

function parseFillRequest(body: Buffer): FillRequest | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
  const keys = ["requestId", "userId", "botId", "runId", "itemId", "origin"];
  if (typeof value !== "object" || value === null) return undefined;
  const entries = Object.entries(value);
  if (entries.length !== keys.length || entries.some(([k, v]) => !keys.includes(k) || !v))
    return undefined;
  const fill = value as FillRequest;
  const ids = [fill.requestId, fill.userId, fill.botId, fill.itemId];
  if (ids.some((id) => typeof id !== "string" || !ID.test(id))) return undefined;
  if (typeof fill.runId !== "string" || !RUN_ID.test(fill.runId)) return undefined;
  if (typeof fill.origin !== "string" || siteOrigin(fill.origin) !== fill.origin) return undefined;
  return fill;
}

function parseSaveRequest(body: Buffer): SaveRequest | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
  const keys = ["botId", "login", "origin", "requestId", "runId", "userId"];
  if (typeof value !== "object" || value === null) return undefined;
  const entries = Object.entries(value);
  if (entries.length !== keys.length || entries.some(([k, v]) => !keys.includes(k) || !v))
    return undefined;
  const save = value as SaveRequest;
  if (
    [save.requestId, save.userId, save.botId].some((id) => typeof id !== "string" || !ID.test(id))
  )
    return undefined;
  if (typeof save.runId !== "string" || !RUN_ID.test(save.runId)) return undefined;
  if (typeof save.login !== "string") return undefined;
  if (typeof save.origin !== "string" || !save.origin.startsWith("https://")) return undefined;
  return siteOrigin(save.origin) === save.origin ? save : undefined;
}

function parseSavedLogin(text: string): { title: string; fields: Field[] } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const { title, fields } = (value ?? {}) as Record<string, unknown>;
  if (typeof title !== "string" || !Array.isArray(fields) || !fields.length || fields.length > 8)
    return undefined;
  const valid = fields.every((field: Record<string, unknown>) => {
    const { label, value: typed, hidden } = field ?? {};
    return typeof label === "string" && typeof typed === "string" && typeof hidden === "boolean";
  });
  if (!valid) return undefined;
  return {
    title,
    fields: (fields as Field[]).map(({ label, value: typed, hidden }) => ({
      label,
      value: typed,
      hidden,
    })),
  };
}

async function answer(
  pathname: string,
  method: string | undefined,
  body: Buffer,
  pairing: Pairing,
  auth: { key: Buffer; nonce: string },
): Promise<Answer> {
  const ok = (payload?: string, audit: Record<string, unknown> = {}): Answer => ({
    status: 200,
    body: {
      connectionId: pairing.connectionId,
      nonce: auth.nonce,
      ...(payload && { payload }),
      status: "ok",
      userId: pairing.userId,
      v: 1,
    },
    audit,
  });
  const fail = (status: keyof typeof ERRORS, audit: Record<string, unknown> = {}): Answer => ({
    status,
    body: { error: ERRORS[status] },
    audit,
  });

  const nonce = Buffer.from(auth.nonce, "base64url");
  const route = `${method} ${pathname}`;
  if (route === "GET /v1/health") return ok();

  const catalog = (data: { items: unknown[]; sharing?: unknown; saves?: boolean }, omitted = 0) => {
    const sealed = seal(
      auth.key,
      ["catalog", pairing.connectionId, "", "", auth.nonce],
      nonce,
      JSON.stringify(data),
    );
    const result = ok(sealed, { items: data.items.length, ...(omitted && { omitted }) });
    if (
      data.items.length > CATALOG_MAX_ITEMS ||
      Buffer.byteLength(JSON.stringify(result.body)) > ANSWER_MAX_BYTES
    )
      return fail(413);
    return result;
  };
  const { profile } = pairing;
  if (Boolean(profile) !== (command === "share")) return fail(403);
  const selecting = route === "POST /v1/collection";
  const listing = route === "GET /v1/catalog";
  const fill =
    route === "POST /v1/fill" || route === "POST /v1/code" ? parseFillRequest(body) : undefined;
  const audit = fill
    ? { item: fill.itemId, origin: fill.origin, bot: fill.botId, run: fill.runId }
    : {};
  if (fill && !checkBotRateLimit(fill.botId, Date.now())) return fail(429, audit);
  const parsedId = fill && splitItemId(fill.itemId);
  if (fill && (fill.userId !== pairing.userId || !fill.origin.startsWith("https://") || !parsedId))
    return fail(403, audit);
  let config: GatewayConfig;
  if (profile) {
    if (!listing && !selecting) {
      if (route !== "POST /v1/fill" && route !== "POST /v1/code") return fail(403);
      if (
        !profile.grant ||
        !fill ||
        (profile.grant.bots !== "any" && !profile.grant.bots.includes(fill.botId))
      )
        return fail(403, audit);
    }
    const grant = selecting ? parseGrant(body) : profile.grant;
    if (selecting && (!grant || (profile.grant && !isDeepStrictEqual(profile.grant, grant))))
      return fail(403);
    const { account, visible } = await sharedCollections(options.bw, profile);
    if (!grant) {
      if (visible.length > CATALOG_MAX_ITEMS) return fail(413);
      const choices = await collectionChoices(options.bw, account, visible);
      return catalog({ items: [], sharing: { choices } });
    }
    const collection = visible.find((entry) => entry.id === grant.collectionId);
    if (!collection) return fail(403, audit);
    config = readOnlyConfig(account, collection, grant.bots);
    if (listing || selecting) {
      const [[selected], { items }] = await profileCommands([
        collectionChoices(options.bw, account, [collection]),
        buildCatalog(options.bw, options.config, config, 0),
      ]);
      const result = catalog({ items, sharing: { selected, bots: grant.bots } });
      if (result.status === 200 && !profile.grant) {
        // Another selection or an unpair while bw was running wins.
        const live = readPairing();
        if (live?.key !== pairing.key) return fail(403);
        if (live.profile?.grant)
          return isDeepStrictEqual(live.profile.grant, grant) ? result : fail(403);
        writeAtomic(
          options.pairing,
          JSON.stringify({ ...pairing, profile: { ...profile, grant } }),
        );
      }
      return result;
    }
  } else {
    config = readConfig(options.config);
    if (JSON.stringify(config.accounts) !== verifiedAccounts)
      throw new Error("Accounts changed in config.json. Restart the gateway to check them.");
    if (listing) {
      const { items: all, saves } = await buildCatalog(
        options.bw,
        options.config,
        config,
        syncIntervalMs,
      );
      const items = fitting(
        all,
        JSON.stringify(ok("").body).length + '"payload":"",'.length,
        saves,
      );
      return catalog({ items, ...(saves && { saves: true }) }, all.length - items.length);
    }
  }

  if (route === "POST /v1/save") {
    const save = parseSaveRequest(body);
    if (!save || save.userId !== pairing.userId) return fail(400);
    const audit = { origin: save.origin, bot: save.botId, run: save.runId };
    const target = findSaveRule(config, save.botId, save.origin);
    if (!target) return fail(403, audit);
    const opened = openSaved(
      auth.key,
      ["save-req", pairing.connectionId, save.origin, save.requestId],
      nonce,
      save.login,
    );
    const login = opened && parseSavedLogin(opened);
    if (!login) return fail(400, audit);
    const payload = buildBwLoginPayload(login, save.origin, target.rule);
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
    const createdRaw = await runBw(
      options.bw,
      options.config,
      target.account,
      ["create", "item"],
      encoded,
    );
    const created = JSON.parse(createdRaw) as { id?: unknown };
    if (typeof created?.id !== "string" || !VW_ITEM_ID.test(created.id)) {
      throw new Error(
        `Vaultwarden returned an unexpected item id for account ${target.account.id}`,
      );
    }
    const itemId = namespaceItemId(target.account.id, created.id);
    return ok(
      seal(
        auth.key,
        ["save", pairing.connectionId, "", save.origin, auth.nonce],
        nonce,
        JSON.stringify({ itemId, requestId: save.requestId }),
      ),
      { ...audit, account: target.account.id, item: itemId },
    );
  }

  if (route !== "POST /v1/fill" && route !== "POST /v1/code") return fail(404);
  const kind = pathname === "/v1/fill" ? "fill" : "code";
  if (!fill) return fail(400);
  if (!parsedId) return fail(403, audit);
  const account = config.accounts.find((entry) => entry.id === parsedId.accountId);
  if (!account) return fail(403, audit);
  const hasAnyBotRule = config.rules.some(
    (rule) =>
      rule.account === account.id &&
      ruleAllowsBot(rule, fill.botId) &&
      ruleAllowsSite(rule, fill.origin),
  );
  if (!hasAnyBotRule) return fail(403, { ...audit, account: account.id });

  // A rotated password or a moved item must not wait for the next catalog refresh.
  if (!profile) await maybeSyncAccount(options.bw, options.config, account, syncIntervalMs);
  const rawItem = await runBw(options.bw, options.config, account, [
    "get",
    "item",
    parsedId.vwItemId,
  ]);
  const item = parseBwJson<BwItem>(rawItem, "item");
  if (profile && readPairing()?.key !== pairing.key) return fail(403, audit);
  // `bw get item` also matches by name, so only the exact item counts.
  if (
    item.id !== parsedId.vwItemId ||
    !canReadItem(config, account.id, item, fill.origin, fill.botId)
  ) {
    return fail(403, { ...audit, account: account.id });
  }

  const ids = { itemId: fill.itemId, origin: fill.origin, requestId: fill.requestId };
  let plaintext: string;
  if (kind === "fill") {
    const fields = extractFields(item, Boolean(profile)).map(({ hidden, label, value }) => ({
      hidden,
      label,
      value,
    }));
    if (!fields.length) return fail(403, { ...audit, account: account.id });
    plaintext = JSON.stringify({ fields, ...ids });
  } else {
    if (typeof item.login?.totp !== "string" || !parseTotpSpec(item.login.totp)) {
      return fail(403, { ...audit, account: account.id });
    }
    // Read after the lookup: a slow CLI may have crossed the period boundary.
    const { code, validUntil } = generateTotp(item.login.totp, Date.now());
    plaintext = JSON.stringify({ code, ...ids, validUntil });
  }
  return ok(
    seal(
      auth.key,
      [kind, pairing.connectionId, fill.itemId, fill.origin, auth.nonce],
      nonce,
      plaintext,
    ),
    { ...audit, account: account.id },
  );
}

function respond(response: ServerResponse, status: number, body: string, sig?: string) {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    connection: "close",
    ...(sig && { "x-ecp-sig": sig }),
  });
  response.end(body);
}

function auditLine(pathname: string, status: number, details: Record<string, unknown> = {}) {
  const result = status === 200 ? "ok" : ERRORS[status as keyof typeof ERRORS];
  console.log(JSON.stringify({ at: new Date().toISOString(), path: pathname, result, ...details }));
}

// A forced sync clears the CLI profile before repopulating it. Keep each guided
// sync and its reads together so another request cannot see a half-written vault.
let profileReady = Promise.resolve();

async function handle(request: IncomingMessage, response: ServerResponse) {
  const target = request.url ?? "";
  const pathname = target.split("?")[0] ?? "";
  if (!target.startsWith("/") || target.includes("?") || request.headers["transfer-encoding"]) {
    auditLine(pathname, 400);
    return respond(response, 400, JSON.stringify({ error: ERRORS[400] }));
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_MAX_BYTES) {
      auditLine(pathname, 413);
      return respond(response, 413, JSON.stringify({ error: ERRORS[413] }));
    }
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  const pairing = readPairing();
  const auth = authenticate(request, pathname, body, pairing);
  if (!pairing || !auth) {
    auditLine(pathname, 401);
    return respond(response, 401, JSON.stringify({ error: ERRORS[401] }));
  }
  let result: Answer;
  try {
    if (pairing.profile && pathname !== "/v1/health") {
      const previous = profileReady;
      const { promise, resolve } = Promise.withResolvers<void>();
      profileReady = promise;
      await previous;
      try {
        if (response.destroyed) return;
        const live = readPairing();
        if (live?.key !== pairing.key) throw new Error("Pairing changed.");
        result = await answer(pathname, request.method, body, live, auth);
      } finally {
        resolve();
      }
    } else {
      result = await answer(pathname, request.method, body, pairing, auth);
    }
  } catch (error) {
    console.error(`Could not answer: ${(error as Error).message}`);
    result = { status: 503, body: { error: ERRORS[503] }, audit: {} };
  }
  const text = JSON.stringify(result.body);
  const responseKey = hkdf(auth.key, Buffer.alloc(0), "ecp1 res");
  const sig = hmacHex(responseKey, ["res", auth.nonce, result.status, sha256Hex(text)].join("\n"));
  auditLine(pathname, result.status, result.audit);
  respond(response, result.status, text, sig);
}

async function pair(profile?: Profile) {
  process.stderr.write("Paste the pairing string from Rakazo, then press Enter: ");
  const lines = createInterface({ input: process.stdin, terminal: false });
  const { value: line = "" } = await lines[Symbol.asyncIterator]().next();
  lines.close();
  const [version, connectionId = "", userId = "", key = "", ...rest] = line.trim().split(".");
  if (
    version !== "ecp1" ||
    rest.length ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(connectionId) ||
    !ID.test(userId) ||
    decodeBase64Url(key)?.length !== 32
  ) {
    console.error("\nThat is not a pairing string. Copy it again from Rakazo.");
    process.exitCode = 1;
    return;
  }
  writeAtomic(
    options.pairing,
    JSON.stringify({ connectionId, userId, key, profile } satisfies Pairing),
  );
  console.error(`Paired connection ${connectionId}. Saved in ${options.pairing}.`);
}

function unpair() {
  rmSync(options.pairing, { force: true });
  console.error(`Removed ${options.pairing}.`);
}

async function check() {
  const config = readConfig(options.config);
  let okAll = true;
  for (const account of config.accounts) {
    if (!process.env[account.sessionEnv]) {
      console.error(`FAIL ${account.id}: environment variable ${account.sessionEnv} is not set.`);
      okAll = false;
      continue;
    }
    try {
      const problem = await verifyAccountServer(options.bw, options.config, account);
      if (problem) {
        console.error(`FAIL ${account.id}: ${problem}.`);
        okAll = false;
      } else {
        console.log(`OK ${account.id}: unlocked on ${account.server}`);
      }
    } catch (error) {
      console.error(`FAIL ${account.id}: ${(error as Error).message}`);
      okAll = false;
    }
  }
  if (!okAll) process.exitCode = 1;
}

async function serve() {
  const paired = readPairing();
  if (paired && Boolean(paired.profile) !== (command === "share"))
    throw new Error("Use the original pairing mode or unpair first.");
  if (command === "share") {
    const profile = await activeProfile(options.bw, paired?.profile);
    if (!paired) {
      await pair(profile);
      if (!readPairing()) return;
    }
  } else {
    const config = readConfig(options.config);
    for (const account of config.accounts) {
      const problem = await verifyAccountServer(options.bw, options.config, account);
      if (problem) throw new Error(`${account.id}: ${problem}`);
    }
    verifiedAccounts = JSON.stringify(config.accounts);
  }
  const port = Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Bad port: ${options.port}`);
    process.exitCode = 1;
    return;
  }
  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(`Could not answer: ${(error as Error).message}`);
      if (!res.headersSent) respond(res, 503, JSON.stringify({ error: ERRORS[503] }));
      else res.end();
    });
  });
  // A client that opens a request and never finishes it must not hold the gateway.
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.listen(port, options.host, () => {
    const address = server.address() as AddressInfo;
    console.error(
      `Vaultwarden credential provider listening on http://${address.address}:${address.port}.`,
    );
  });
}

const command = positionals[0];
if (command === "pair") {
  void pair();
} else if (command === "unpair") {
  unpair();
} else if (command === "check") {
  void check();
} else if (command === "serve" || command === "share") {
  serve().catch((error: unknown) => {
    console.error(`Cannot start: ${(error as Error).message}`);
    process.exitCode = 1;
  });
} else {
  console.error("Usage: node gateway.ts <pair|unpair|check|serve|share> [options]");
  process.exitCode = 1;
}
