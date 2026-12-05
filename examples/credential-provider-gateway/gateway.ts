// An example credential provider for trying Rakazo's external credential providers
// (docs/external-credentials.md). It serves logins from a plain-text JSON file, so it is for
// practice logins only, never real secrets. Node 24 runs it as is: `node gateway.ts serve`.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

type Field = { label: string; value: string; hidden: boolean };
type Login = { id: string; title: string; fields: Field[]; totp?: string };
/** Lets these bots ("any" for every bot) use one login on these sites. */
type Rule = { login: string; sites: string[]; bots: "any" | string[] };
type LoginsFile = { logins: Login[]; allow: Rule[] };
type Pairing = { connectionId: string; userId: string; key: string };
/** A login sent from Rakazo, held until approved here. Plain text, like the logins file. */
type Save = {
  requestId: string;
  saveId: string;
  /** The request's JSON exactly as sent: the same bytes again are the same request. */
  plaintext: string;
  state: "pending" | "saved" | "rejected" | "expired";
  expiresAt: number;
  endedAt?: number;
  /** A saved one's login, its field labels and whether it makes codes, kept for its status. */
  itemId?: string;
  fields?: { hidden: boolean; label: string }[];
  code?: boolean;
};
type SaveRequest = {
  bot: string;
  fields: Field[];
  origin: string;
  otp?: string;
  title: string;
};
/** A request that checked out: the pairing key and its own timestamp and nonce. */
type Auth = { key: Buffer; nonce: string; ts: string };
type Answer = { status: number; body: Record<string, unknown>; audit: Record<string, unknown> };

const SKEW_MS = 60_000;
const BODY_MAX_BYTES = 16 * 1024;
/** The most of an answer the client reads. */
const ANSWER_MAX_BYTES = 64 * 1024;
const CATALOG_MAX_ITEMS = 500;
const FILLS_PER_MINUTE = 30;
const SAVE_TTL_MS = 15 * 60_000;
const SAVES_PENDING_MAX = 5;
/** Ended saves are answered for a day, then forgotten. */
const SAVE_KEPT_MS = 24 * 60 * 60_000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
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
    logins: { type: "string", default: path.join(import.meta.dirname, "logins.json") },
    pairing: { type: "string", default: path.join(import.meta.dirname, "pairing.json") },
    saves: { type: "string", default: path.join(import.meta.dirname, "saves.json") },
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8787" },
  },
});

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

function openSaveRequest(key: Buffer, aad: string[], nonce: Buffer, payload: string): string {
  const bytes = decodeBase64Url(payload);
  if (!bytes || bytes.length < 12 + 16) throw new Error("bad payload");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    hkdf(key, nonce, "ecp1 save req"),
    bytes.subarray(0, 12),
  );
  decipher.setAAD(Buffer.from(aad.join("\n")));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  const opened = decipher.update(bytes.subarray(12, bytes.length - 16));
  return Buffer.concat([opened, decipher.final()]).toString("utf8");
}

/** RFC 6238 with SHA-1, 30-second steps and 6 digits, as most sites set up. */
function totp(secret: string, now: number): { code: string; validUntil: number } {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret.toUpperCase().replace(/[\s=]/g, "")) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error("The totp secret is not base32.");
    bits += index.toString(2).padStart(5, "0");
  }
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
  const step = Math.floor(now / 30_000);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0xf;
  const number = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return { code: String(number).padStart(6, "0"), validUntil: (step + 1) * 30_000 };
}

// Files, read on every request so edits apply at once.

function readPairing(): Pairing | undefined {
  if (!existsSync(options.pairing)) return undefined;
  return JSON.parse(readFileSync(options.pairing, "utf8")) as Pairing;
}

const strings = (value: unknown) =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

/** A rule in any other shape refuses every request until the file is fixed. */
function readLogins(): LoginsFile {
  const file = JSON.parse(readFileSync(options.logins, "utf8")) as LoginsFile;
  for (const rule of file.allow as unknown[]) {
    const { login, sites, bots } = (rule ?? {}) as Record<string, unknown>;
    if (typeof login !== "string" || !strings(sites) || (bots !== "any" && !strings(bots)))
      throw new Error(
        `${options.logins}: each rule needs a login, its sites, and "any" or a list of bots.`,
      );
  }
  return file;
}

const siteOrigin = (url: string) => (URL.canParse(url) ? new URL(url).origin : "");

/**
 * Saves sent from Rakazo; pending ones past their time are expired, ended ones forgotten. Either
 * change is written back at once, so an expired request's values leave the file.
 */
function readSaves(): Save[] {
  if (!existsSync(options.saves)) return [];
  const now = Date.now();
  const stored = JSON.parse(readFileSync(options.saves, "utf8")) as Save[];
  const saves = stored
    .map((save) =>
      save.state === "pending" && save.expiresAt <= now
        ? { ...save, state: "expired" as const, plaintext: "", endedAt: now }
        : save,
    )
    .filter((save) => !save.endedAt || save.endedAt > now - SAVE_KEPT_MS);
  if (JSON.stringify(saves) !== JSON.stringify(stored)) writeSaves(saves);
  return saves;
}

function writeSaves(saves: Save[]) {
  writeFileSync(options.saves, JSON.stringify(saves, null, 2), { mode: 0o600 });
  chmodSync(options.saves, 0o600);
}

/** The base32 key of a SHA-1, 6-digit, 30-second setup link: the only codes this example makes. */
function totpSecret(otp: string): string | undefined {
  if (!URL.canParse(otp)) return undefined;
  const url = new URL(otp);
  const param = (name: string, fallback: string) => url.searchParams.get(name) ?? fallback;
  const secret = url.searchParams.get("secret") ?? "";
  if (url.protocol !== "otpauth:" || url.host !== "totp" || !/^[A-Za-z2-7]{16,128}=*$/.test(secret))
    return undefined;
  if (param("algorithm", "SHA1").toUpperCase() !== "SHA1") return undefined;
  if (param("digits", "6") !== "6" || param("period", "30") !== "30") return undefined;
  return secret;
}

const CONTROL = /\p{Cc}/u;

/** A save's JSON in exactly the shape the protocol allows, or undefined. */
function parseSaveRequest(plaintext: string): SaveRequest | undefined {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(plaintext);
  } catch {
    return undefined;
  }
  const { bot, fields, origin, otp, title, note, url, ...rest } = value ?? {};
  if (Object.keys(rest).length || note !== undefined || url !== undefined) return undefined;
  if (typeof bot !== "string" || (bot !== "*" && !ID.test(bot))) return undefined;
  // Shown on the terminal before the owner approves, so no control characters anywhere in it.
  if (typeof title !== "string" || !title.trim() || title.length > 256 || CONTROL.test(title))
    return undefined;
  if (typeof origin !== "string" || siteOrigin(origin) !== origin) return undefined;
  if (!origin.startsWith("https://")) return undefined;
  if (otp !== undefined && (typeof otp !== "string" || !totpSecret(otp))) return undefined;
  if (!Array.isArray(fields) || !fields.length || fields.length > 8) return undefined;
  const valid = fields.every(
    (field) =>
      typeof field?.label === "string" &&
      /^[^\p{Cc}]{1,64}$/u.test(field.label) &&
      typeof field.value === "string" &&
      !CONTROL.test(field.value) &&
      field.value.length > 0 &&
      field.value.length <= 4096 &&
      typeof field.hidden === "boolean",
  );
  const labels = new Set(fields.map((field) => String(field?.label).toLowerCase()));
  if (!valid || labels.size !== fields.length) return undefined;
  return { bot, fields, origin, ...(typeof otp === "string" && { otp }), title };
}

/** A save as its status payload, keys in sorted order. */
function saveStatus(save: Save): string {
  // From the save itself, so the answer stays whole after its login is edited or deleted.
  const saved = save.state === "saved" && save.itemId && save.fields;
  return JSON.stringify({
    ...(saved && save.code && { code: true }),
    ...(save.state === "pending" && { expiresAt: save.expiresAt }),
    ...(saved && { fields: save.fields }),
    ...(saved && { itemId: save.itemId }),
    requestId: save.requestId,
    saveId: save.saveId,
    state: save.state,
  });
}

function allowed(file: LoginsFile, login: Login, origin: string, botId: string): boolean {
  return file.allow.some(
    (rule) =>
      rule.login === login.id &&
      rule.sites.some((site) => siteOrigin(site) === origin) &&
      (rule.bots === "any" || rule.bots.includes(botId)),
  );
}

/** Logins some rule allows, with the HTTPS sites they are allowed on: never a value. */
function catalog(file: LoginsFile) {
  return file.logins.flatMap((login) => {
    const sites = file.allow.flatMap((rule) => (rule.login === login.id ? rule.sites : []));
    const urls = [...new Set(sites.map(siteOrigin))].filter((url) => url.startsWith("https://"));
    if (!ID.test(login.id) || !urls.length) return [];
    const fields = login.fields.map(({ label, hidden }) => ({ label, hidden }));
    const revision = createHash("sha256")
      .update(JSON.stringify([login.title, urls, fields, Boolean(login.totp)]))
      .digest()
      .readUInt32BE(0);
    return [
      {
        id: login.id,
        title: login.title,
        urls,
        fields,
        revision,
        ...(login.totp && { code: true }),
      },
    ];
  });
}

/** The first items whose sealed catalog still fits an answer with this much else in it. */
function fitting<T>(items: T[], envelopeBytes: number): T[] {
  // The payload is base64url(12-byte IV ‖ ciphertext ‖ 16-byte tag) of {"items":[...]}.
  const payloadBytes = (plaintext: number) => Math.ceil(((plaintext + 28) * 4) / 3);
  let plaintext = JSON.stringify({ items: [] }).length;
  let count = 0;
  for (const item of items.slice(0, CATALOG_MAX_ITEMS)) {
    const next = plaintext + Buffer.byteLength(JSON.stringify(item)) + (count ? 1 : 0);
    if (envelopeBytes + payloadBytes(next) > ANSWER_MAX_BYTES) break;
    plaintext = next;
    count += 1;
  }
  return items.slice(0, count);
}

// Requests.

const seenNonces = new Map<string, number>();
const startedAt = Date.now();
let recentFills: number[] = [];

/** Checks the signature, clock and nonce; the nonce is kept only once the signature holds. */
function authenticate(
  request: IncomingMessage,
  pathname: string,
  body: Buffer,
  pairing: Pairing | undefined,
): Auth | undefined {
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
  // Nonces are kept in memory: a request signed before this process started is refused too.
  if (time < startedAt || decodeBase64Url(nonce)?.length !== 16) return undefined;
  const key = Buffer.from(pairing.key, "base64url");
  const canonical = ["req", request.method, pathname, ts, nonce, sha256Hex(body)].join("\n");
  if (!sameText(header("x-ecp-sig"), hmacHex(hkdf(key, Buffer.alloc(0), "ecp1 req"), canonical)))
    return undefined;
  for (const [seen, expires] of seenNonces) if (expires < now) seenNonces.delete(seen);
  if (seenNonces.has(nonce)) return undefined;
  seenNonces.set(nonce, time + SKEW_MS);
  return { key, nonce, ts };
}

type FillRequest = Record<"requestId" | "userId" | "botId" | "runId" | "itemId" | "origin", string>;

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

function answer(
  pathname: string,
  method: string | undefined,
  body: Buffer,
  pairing: Pairing,
  auth: Auth,
): Answer {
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
  if (route === "GET /v1/catalog") {
    const all = catalog(readLogins());
    const items = fitting(all, JSON.stringify(ok("").body).length + '"payload":"",'.length);
    const sealed = seal(
      auth.key,
      ["catalog", pairing.connectionId, "", "", auth.nonce],
      nonce,
      JSON.stringify({ items }),
    );
    const omitted = all.length - items.length;
    return ok(sealed, { items: items.length, ...(omitted && { omitted }) });
  }
  if (route === "GET /v1/save" || route === "POST /v1/save" || pathname.startsWith("/v1/save/"))
    return answerSave(route, pathname, body, pairing, auth, ok, fail);
  if (route !== "POST /v1/fill" && route !== "POST /v1/code") return fail(404);
  const kind = pathname === "/v1/fill" ? "fill" : "code";
  const fill = parseFillRequest(body);
  if (!fill) return fail(400);
  const audit = { item: fill.itemId, origin: fill.origin, bot: fill.botId, run: fill.runId };
  const now = Date.now();
  recentFills = recentFills.filter((at) => at > now - 60_000);
  if (recentFills.length >= FILLS_PER_MINUTE) return fail(429, audit);
  recentFills.push(now);
  const file = readLogins();
  const login = file.logins.find((entry) => entry.id === fill.itemId);
  if (
    fill.userId !== pairing.userId ||
    !login ||
    !fill.origin.startsWith("https://") ||
    !allowed(file, login, fill.origin, fill.botId) ||
    (kind === "code" && !login.totp)
  )
    return fail(403, audit);
  // Keys in sorted order, as in the shared test vectors.
  const ids = { itemId: fill.itemId, origin: fill.origin, requestId: fill.requestId };
  let plaintext: string;
  if (kind === "fill") {
    const fields = login.fields.map(({ hidden, label, value }) => ({ hidden, label, value }));
    plaintext = JSON.stringify({ fields, ...ids });
  } else {
    const { code, validUntil } = totp(login.totp!, now);
    plaintext = JSON.stringify({ code, ...ids, validUntil });
  }
  return ok(
    seal(
      auth.key,
      [kind, pairing.connectionId, fill.itemId, fill.origin, auth.nonce],
      nonce,
      plaintext,
    ),
    audit,
  );
}

const SAVE_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

function answerSave(
  route: string,
  pathname: string,
  body: Buffer,
  pairing: Pairing,
  auth: Auth,
  ok: (payload?: string, audit?: Record<string, unknown>) => Answer,
  fail: (status: keyof typeof ERRORS, audit?: Record<string, unknown>) => Answer,
): Answer {
  const nonce = Buffer.from(auth.nonce, "base64url");
  const sealed = (requestId: string, plaintext: string) =>
    seal(auth.key, ["save", pairing.connectionId, requestId, "", auth.nonce], nonce, plaintext);
  if (route === "GET /v1/save")
    return ok(
      sealed("", JSON.stringify({ maxPending: SAVES_PENDING_MAX, ttlMs: SAVE_TTL_MS, v: 1 })),
    );
  const saves = readSaves();
  if (route.startsWith("GET /v1/save/")) {
    const requestId = pathname.slice("/v1/save/".length);
    const save = saves.find((entry) => entry.requestId === requestId);
    if (!save) return fail(403, { request: requestId });
    return ok(sealed(requestId, saveStatus(save)), { request: requestId, state: save.state });
  }
  if (route !== "POST /v1/save") return fail(404);
  let sent: { payload?: unknown; requestId?: unknown; userId?: unknown };
  try {
    sent = JSON.parse(body.toString("utf8"));
  } catch {
    return fail(400);
  }
  const { payload, requestId, userId } = sent ?? {};
  if (
    typeof payload !== "string" ||
    typeof requestId !== "string" ||
    !SAVE_REQUEST_ID.test(requestId)
  )
    return fail(400);
  if (userId !== pairing.userId) return fail(403, { request: requestId });
  let plaintext: string;
  try {
    plaintext = openSaveRequest(
      auth.key,
      ["save-req", pairing.connectionId, "/v1/save", auth.ts, auth.nonce, requestId],
      nonce,
      payload,
    );
  } catch {
    return fail(400, { request: requestId });
  }
  const request = parseSaveRequest(plaintext);
  if (!request) return fail(400, { request: requestId });
  const audit = { request: requestId, origin: request.origin, bot: request.bot };
  const known = saves.find((entry) => entry.requestId === requestId);
  // The request is wiped once it ends, so a resend after that is answered with how it ended.
  if (known?.plaintext && known.plaintext !== plaintext) return fail(409, audit);
  if (known) return ok(sealed(requestId, saveStatus(known)), { ...audit, state: known.state });
  if (saves.filter((entry) => entry.state === "pending").length >= SAVES_PENDING_MAX)
    return fail(429, audit);
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const save: Save = {
    requestId,
    saveId: [...randomBytes(8)].map((byte) => alphabet[byte % 32]).join(""),
    plaintext,
    state: "pending",
    expiresAt: Date.now() + SAVE_TTL_MS,
  };
  writeSaves([...saves, save]);
  console.error(`Save ${save.saveId} waits for approval: node gateway.ts approve ${save.saveId}`);
  return ok(sealed(requestId, saveStatus(save)), { ...audit, save: save.saveId, state: "pending" });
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

/** One line per request: the outcome and ids, never a value. */
function auditLine(pathname: string, status: number, details: Record<string, unknown> = {}) {
  const result = status === 200 ? "ok" : ERRORS[status as keyof typeof ERRORS];
  console.log(JSON.stringify({ at: new Date().toISOString(), path: pathname, result, ...details }));
}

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
    result = answer(pathname, request.method, body, pairing, auth);
  } catch (error) {
    console.error(`Could not answer: ${(error as Error).message}`);
    result = { status: 503, body: { error: ERRORS[503] }, audit: {} };
  }
  // Signed with the response key, so the client knows the answer is this provider's.
  const text = JSON.stringify(result.body);
  const responseKey = hkdf(auth.key, Buffer.alloc(0), "ecp1 res");
  const sig = hmacHex(responseKey, ["res", auth.nonce, result.status, sha256Hex(text)].join("\n"));
  auditLine(pathname, result.status, result.audit);
  respond(response, result.status, text, sig);
}

// Commands.

async function pair() {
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
  writeFileSync(options.pairing, JSON.stringify({ connectionId, userId, key } satisfies Pairing), {
    mode: 0o600,
  });
  chmodSync(options.pairing, 0o600);
  console.error(`\nPaired with connection ${connectionId}.`);
}

/** What the owner checks before approving: never the password. */
function describeSave(save: Save): string {
  const request = parseSaveRequest(save.plaintext);
  if (!request) return `${save.saveId}  (unreadable)`;
  const username = request.fields.find((field) => !field.hidden)?.value ?? "";
  const bot = request.bot === "*" ? "any login bot" : `bot ${request.bot}`;
  const code = request.otp ? ", with an authenticator key" : "";
  return `${save.saveId}  ${request.title} at ${request.origin} as ${username}, for ${bot}${code}`;
}

function pending() {
  const saves = readSaves().filter((save) => save.state === "pending");
  console.log(saves.length ? saves.map(describeSave).join("\n") : "No saves are waiting.");
}

/** The pending save with this code, or undefined after saying why. */
function waitingSave(saves: Save[], saveId: string | undefined): Save | undefined {
  const save = saves.find((entry) => entry.saveId === saveId && entry.state === "pending");
  if (!save) {
    console.error(`No save ${saveId ?? ""} is waiting. See \`node gateway.ts pending\`.`);
    process.exitCode = 1;
  }
  return save;
}

function end(saves: Save[], save: Save, change: Partial<Save>) {
  writeSaves(
    saves.map((entry) =>
      entry === save ? { ...entry, ...change, plaintext: "", endedAt: Date.now() } : entry,
    ),
  );
}

/** Asks on the terminal, then adds the login and a rule for its bot and site to the logins file. */
async function approve() {
  const saves = readSaves();
  const save = waitingSave(saves, positionals[1]);
  const request = save && parseSaveRequest(save.plaintext);
  if (!save || !request) return;
  process.stderr.write(`${describeSave(save)}\nSave it in ${options.logins}? [y/N] `);
  const lines = createInterface({ input: process.stdin, terminal: false });
  const { value: line = "" } = await lines[Symbol.asyncIterator]().next();
  lines.close();
  if (line.trim().toLowerCase() !== "y") {
    console.error("Not saved. It is still waiting.");
    return;
  }
  // Read again: it may have expired, or been approved elsewhere, while the question was open.
  const now = readSaves();
  const still = waitingSave(now, save.saveId);
  if (!still) return;
  const file = readLogins();
  const id = `saved-${save.saveId}`;
  // A login already written by an approval that stopped before ending the save is not added twice.
  if (!file.logins.some((login) => login.id === id)) {
    const secret = request.otp && totpSecret(request.otp);
    file.logins.push({
      id,
      title: request.title,
      fields: request.fields,
      ...(secret && { totp: secret }),
    });
    file.allow.push({
      login: id,
      sites: [request.origin],
      bots: request.bot === "*" ? "any" : [request.bot],
    });
    writeFileSync(options.logins, JSON.stringify(file, null, 2));
  }
  end(now, still, {
    state: "saved",
    itemId: id,
    fields: request.fields.map(({ hidden, label }) => ({ hidden, label })),
    code: Boolean(request.otp && totpSecret(request.otp)),
  });
  console.error(`Saved as ${id}.`);
}

function reject() {
  const saves = readSaves();
  const save = waitingSave(saves, positionals[1]);
  if (!save) return;
  end(saves, save, { state: "rejected" });
  console.error(`Rejected ${save.saveId}.`);
}

function serve() {
  if (!existsSync(options.logins)) {
    console.error(`No ${options.logins}. Copy logins.example.json to it first.`);
    process.exitCode = 1;
    return;
  }
  const server = createServer({ maxHeaderSize: 8 * 1024 }, (request, response) => {
    handle(request, response).catch((error: Error) => {
      console.error(`Request failed: ${error.message}`);
      response.destroy();
    });
  });
  server.headersTimeout = 2_000;
  server.requestTimeout = 5_000;
  server.maxConnections = 16;
  server.listen(Number(options.port), options.host, () => {
    const paired = readPairing() ? "" : " Not paired yet: run `node gateway.ts pair`.";
    const { port } = server.address() as AddressInfo;
    console.error(`Example credential provider on http://${options.host}:${port}.${paired}`);
  });
}

const commands: Record<string, () => unknown> = {
  pair,
  serve,
  unpair: () => rmSync(options.pairing, { force: true }),
  pending,
  approve,
  reject,
};
const command = commands[positionals[0] ?? ""];
if (command) await command();
else
  console.error(
    "Usage: node gateway.ts pair | serve | unpair | pending | approve <code> | reject <code> [--port 8787] [--logins file]",
  );
