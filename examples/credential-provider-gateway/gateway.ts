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
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
type Answer = { status: number; body: Record<string, unknown>; audit: Record<string, unknown> };

/** Writes beside the target under a fresh name and renames, never following a planted link. */
function writeAtomic(filePath: string, content: string) {
  const temporary = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  try {
    renameSync(temporary, filePath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  chmodSync(filePath, 0o600);
}

const SKEW_MS = 60_000;
const BODY_MAX_BYTES = 16 * 1024;
/** The most of an answer the client reads. */
const ANSWER_MAX_BYTES = 64 * 1024;
const CATALOG_MAX_ITEMS = 500;
const FILLS_PER_MINUTE = 30;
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
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8787" },
    saves: { type: "boolean", default: false },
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

/** Opens a new login a client sealed for this request alone; undefined when it does not open. */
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
  let plaintext = JSON.stringify({ items: [], ...(options.saves && { saves: true }) }).length;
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
): { key: Buffer; nonce: string } | undefined {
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
  return { key, nonce };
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

type SaveRequest = Record<"botId" | "login" | "origin" | "requestId" | "runId" | "userId", string>;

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

/** The title and fields of a sealed new login, or undefined for any other shape. */
function parseSavedLogin(text: string): Pick<Login, "title" | "fields"> | undefined {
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
  const kept = (fields as Field[]).map(({ label, value: typed, hidden }) => ({
    label,
    value: typed,
    hidden,
  }));
  return { title, fields: kept };
}

function answer(
  pathname: string,
  method: string | undefined,
  body: Buffer,
  pairing: Pairing,
  auth: { key: Buffer; nonce: string },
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
      JSON.stringify({ items, ...(options.saves && { saves: true }) }),
    );
    const omitted = all.length - items.length;
    return ok(sealed, { items: items.length, ...(omitted && { omitted }) });
  }
  if (route === "POST /v1/save" && options.saves) {
    const save = parseSaveRequest(body);
    if (!save || save.userId !== pairing.userId) return fail(400);
    const audit = { origin: save.origin, bot: save.botId, run: save.runId };
    const opened = openSaved(
      auth.key,
      ["save-req", pairing.connectionId, save.origin, save.requestId],
      nonce,
      save.login,
    );
    const login = opened && parseSavedLogin(opened);
    if (!login) return fail(400, audit);
    const file = readLogins();
    const id = `saved-${randomBytes(9).toString("base64url")}`;
    file.logins.push({ id, ...login });
    file.allow.push({ login: id, sites: [save.origin], bots: [save.botId] });
    // Written beside it and renamed, so an interrupted save leaves the file as it was.
    writeAtomic(options.logins, `${JSON.stringify(file, null, 2)}\n`);
    return ok(
      seal(
        auth.key,
        ["save", pairing.connectionId, "", save.origin, auth.nonce],
        nonce,
        JSON.stringify({ itemId: id, requestId: save.requestId }),
      ),
      { ...audit, item: id },
    );
  }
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
  writeAtomic(options.pairing, JSON.stringify({ connectionId, userId, key } satisfies Pairing));
  console.error(`\nPaired with connection ${connectionId}.`);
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
};
const command = commands[positionals[0] ?? ""];
if (command) await command();
else
  console.error(
    "Usage: node gateway.ts pair | serve | unpair [--port 8787] [--logins file] [--saves]",
  );
