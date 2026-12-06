// An example texted-code relay for trying Rakazo's texted codes (docs/texted-codes.md). Instead of
// reading a phone's messages, it reads texts you add with `node relay.ts text`, so it is for trying
// the feature only. Node 24 runs it as is: `node relay.ts serve`.

import { createHash, createHmac, createPublicKey, randomBytes, verify } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

type Config = {
  server: string;
  relayId: string;
  /** Signs requests (HMAC-SHA256). */
  requestKey: string;
  /** The server's Ed25519 public key, raw: every answer must be signed with it. */
  serverKey: string;
  /** Keys each text's digest, so the server can tell a text is used once without reading it. */
  refKey: string;
};
type Text = { sender: string; text: string; at: string };
type Window = { cardId: string; origin: string; since: string; until: string };
type Delivery = {
  cardId: string;
  code?: string;
  msgRef: string;
  senderId: string;
  messageTime: string;
  method: "origin_bound" | "generic";
  boundHost?: string;
  iframeHost?: string;
  flags: { sensitive: boolean };
};

const ARMED = "/api/v1/texted-codes/armed";
const CODES = "/api/v1/texted-codes/codes";
/** Longer than the server holds `/armed` (25 seconds). */
const ARMED_TIMEOUT_MS = 40_000;
const RETRY_MS = 5_000;
/** Tries to send one text's code, a few seconds apart, well within the card's ten minutes. */
const DELIVERY_ATTEMPTS = 3;
const ANSWER_MAX_BYTES = 64 * 1024;

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: path.join(import.meta.dirname, "relay.json") },
    inbox: { type: "string", default: path.join(import.meta.dirname, "inbox.jsonl") },
  },
});

// Protocol (tcr1): HMAC-SHA256-signed requests, Ed25519-signed answers bound to the request.

const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmacHex = (key: Buffer, text: string) => createHmac("sha256", key).update(text).digest("hex");

function requestSignature(
  key: Buffer,
  request: { method: string; target: string; ts: string; nonce: string; body: string },
): string {
  const { method, target, ts, nonce, body } = request;
  return hmacHex(key, `tcr1 req\n${method}\n${target}\n${ts}\n${nonce}\n${sha256Hex(body)}`);
}

/** An Ed25519 public key in SPKI DER is this prefix and then its 32 raw bytes (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function answerSigned(serverKey: Buffer, nonce: string, body: string, signature: string) {
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  const key = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, serverKey]),
    format: "der",
    type: "spki",
  });
  const signed = Buffer.from(`tcr1 res\n${nonce}\n${sha256Hex(body)}`);
  return verify(null, signed, key, Buffer.from(signature, "base64url"));
}

/** The cards the relay already has, as `/armed?known=` names them. */
function windowsDigest(windows: readonly Pick<Window, "cardId">[]): string {
  return sha256Hex(
    windows
      .map((window) => window.cardId)
      .sort()
      .join("\n"),
  );
}

// Reading a text. A real relay reads the phone's messages; the rules are the same.

/** The WebOTP format's last line: `@host #code`, or `@top #code @frame` for an embedded page. */
const ORIGIN_BOUND = /(?:^|\n)@([a-z0-9.-]+) #([0-9]{4,8})(?: @([a-z0-9.-]+))?\s*$/i;
const CODE_WORDS = /\b(code|passcode|otp|verification|verify|one[- ]time|pin|login|sign[- ]in)\b/i;
const CODE = /(?<![0-9A-Za-z.,$€£])([0-9]{4,8})(?![0-9A-Za-z.,])/g;
/** A text that could approve money moving or an account change is never typed by a bot. */
const SENSITIVE =
  /\b(pay(ment)?|transfer|transaction|withdraw(al)?|purchase|charge|approve|authori[sz]e|reset|new device|change (your )?(password|email|phone|number))\b/i;

function readText(text: string) {
  const sensitive = SENSITIVE.test(text);
  const bound = ORIGIN_BOUND.exec(text);
  if (bound)
    return {
      method: "origin_bound" as const,
      code: bound[2]!,
      boundHost: bound[1]!.toLowerCase(),
      ...(bound[3] ? { iframeHost: bound[3].toLowerCase() } : {}),
      sensitive,
    };
  if (!CODE_WORDS.test(text)) return undefined;
  const codes = [...text.matchAll(CODE)].map((match) => match[1]!);
  // Two different numbers could be a code and an amount: a person reads that one.
  if (new Set(codes).size !== 1) return undefined;
  return { method: "generic" as const, code: codes[0]!, sensitive };
}

/** The open card a text is for: the one on its host, else the newest one it fits in time. */
function cardFor(
  windows: readonly Window[],
  text: Text,
  read: NonNullable<ReturnType<typeof readText>>,
): Window | undefined {
  const at = Date.parse(text.at);
  if (read.method === "origin_bound")
    return windows.find((window) => new URL(window.origin).hostname === read.boundHost);
  return windows
    .filter((window) => Date.parse(window.since) <= at && at <= Date.parse(window.until))
    .sort((a, b) => Date.parse(b.since) - Date.parse(a.since))[0];
}

// Talking to the server.

function readConfig(): Config {
  if (!existsSync(options.config)) throw new Error("Not paired yet: run `node relay.ts pair`.");
  return JSON.parse(readFileSync(options.config, "utf8")) as Config;
}

async function signedRequest(
  config: Config,
  method: "GET" | "POST",
  target: string,
  body = "",
  signal?: AbortSignal,
): Promise<{ status: number; json?: Record<string, unknown> }> {
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString("hex");
  const key = Buffer.from(config.requestKey, "base64url");
  const response = await fetch(new URL(target, config.server), {
    method,
    headers: {
      "x-tcr-relay": config.relayId,
      "x-tcr-ts": ts,
      "x-tcr-nonce": nonce,
      "x-tcr-sig": requestSignature(key, { method, target, ts, nonce, body }),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body } : {}),
    redirect: "error",
    signal,
  });
  const text = await response.text();
  if (response.status !== 200 || text.length > ANSWER_MAX_BYTES) return { status: response.status };
  // An answer this server's key did not sign, for this request and this relay, is ignored.
  const json = JSON.parse(text) as Record<string, unknown>;
  const signature = response.headers.get("x-tcr-sig") ?? "";
  const serverKey = Buffer.from(config.serverKey, "base64url");
  if (!answerSigned(serverKey, nonce, text, signature) || json.relayId !== config.relayId)
    throw new Error("The answer was not signed by the paired server.");
  return { status: 200, json };
}

let windows: Window[] = [];

async function watchCards(config: Config): Promise<never> {
  for (;;) {
    try {
      const target = `${ARMED}?known=${windowsDigest(windows)}`;
      const answer = await signedRequest(
        config,
        "GET",
        target,
        "",
        AbortSignal.timeout(ARMED_TIMEOUT_MS),
      );
      if (answer.status === 401) throw new Error("The server refused this relay: pair it again.");
      if (answer.status !== 200) throw new Error(`The server answered ${answer.status}.`);
      const next = (answer.json?.enabled ? answer.json.windows : []) as Window[];
      if (windowsDigest(next) !== windowsDigest(windows))
        console.log(`open code cards: ${next.length}`);
      windows = next;
    } catch (error) {
      if (error instanceof Error && error.message.includes("pair it again")) throw error;
      console.error(`asking for code cards failed: ${String(error)}`);
      await sleep(RETRY_MS);
    }
  }
}

async function deliver(config: Config, text: Text) {
  const read = readText(text.text);
  if (!read) return console.log(`text from ${text.sender}: no code`);
  const card = cardFor(windows, text, read);
  if (!card) return console.log(`text from ${text.sender}: no open code card for it`);
  const refKey = Buffer.from(config.refKey, "base64url");
  const delivery: Delivery = {
    cardId: card.cardId,
    // A sensitive text's code never leaves the device: the server is only told it came.
    ...(read.sensitive ? {} : { code: read.code }),
    msgRef: hmacHex(refKey, `${text.sender}\n${text.at}\n${text.text}`),
    senderId: text.sender,
    messageTime: new Date(text.at).toISOString(),
    method: read.method,
    ...(read.method === "origin_bound"
      ? { boundHost: read.boundHost, ...(read.iframeHost ? { iframeHost: read.iframeHost } : {}) }
      : {}),
    flags: { sensitive: read.sensitive },
  };
  const body = JSON.stringify(delivery);
  let answer: Awaited<ReturnType<typeof signedRequest>> | undefined;
  // A lost connection, or a server that is busy or asks the relay to slow down, is tried again;
  // a signed answer or a refusal is final. A repeat of a code that did arrive is refused as used.
  for (let attempt = 1; attempt <= DELIVERY_ATTEMPTS; attempt++) {
    try {
      answer = await signedRequest(config, "POST", CODES, body);
      if (answer.status !== 429 && answer.status < 500) break;
    } catch (error) {
      if (error instanceof Error && error.message.includes("not signed")) throw error;
      answer = undefined;
    }
    if (attempt < DELIVERY_ATTEMPTS) await sleep(RETRY_MS);
  }
  if (!answer) return console.log(`text from ${text.sender}: the server could not be reached`);
  const { status, reason } = answer.json ?? {};
  // One line per text: what happened, never the code.
  console.log(
    `text from ${text.sender} for card ${card.cardId}: ${status ?? answer.status}${reason ? ` (${reason})` : ""}`,
  );
}

/** Each text added to the inbox from now on, in order. */
function followInbox(onText: (text: Text) => Promise<void>) {
  if (!existsSync(options.inbox)) writeFileSync(options.inbox, "", { mode: 0o600 });
  let done = readFileSync(options.inbox, "utf8").split("\n").length - 1;
  let queue = Promise.resolve();
  const readNew = () => {
    const lines = readFileSync(options.inbox, "utf8").split("\n").slice(0, -1);
    for (const line of lines.slice(done))
      queue = queue.then(() => onText(JSON.parse(line) as Text)).catch(console.error);
    done = lines.length;
  };
  watch(options.inbox, readNew);
}

// Commands.

/** The first line typed or piped in, also when the input ends without a newline. */
function ask(question: string): Promise<string> {
  process.stdout.write(question);
  const lines = createInterface({ input: process.stdin });
  return new Promise((resolve) => {
    let answer = "";
    lines.once("line", (line) => {
      answer = line;
      lines.close();
    });
    lines.once("close", () => resolve(answer.trim()));
  });
}

async function pair() {
  const server = positionals[1];
  if (!server || !URL.canParse(server)) throw new Error("Usage: node relay.ts pair <server URL>");
  // Read from the terminal, so the key stays out of the shell's history.
  const parts = (await ask("Pairing string: ")).split(".");
  const [version, relayId, requestKey, serverKey] = parts;
  if (parts.length !== 4 || version !== "tcr1" || !relayId || !requestKey || !serverKey)
    throw new Error("That is not a texted-code pairing string.");
  const config: Config = {
    server: new URL(server).origin,
    relayId,
    requestKey,
    serverKey,
    refKey: randomBytes(32).toString("base64url"),
  };
  writeFileSync(options.config, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(options.config, 0o600);
  console.log(`Paired. Saved to ${options.config}, readable only by you.`);
}

function addText() {
  const [, sender, ...words] = positionals;
  if (!sender || !words.length) throw new Error("Usage: node relay.ts text <sender> <message>");
  const text: Text = { sender, text: words.join(" "), at: new Date().toISOString() };
  appendFileSync(options.inbox, `${JSON.stringify(text)}\n`, { mode: 0o600 });
}

async function serve() {
  const config = readConfig();
  followInbox((text) => deliver(config, text));
  console.log(`Reading texts added to ${options.inbox}.`);
  await watchCards(config);
}

const commands: Record<string, () => unknown> = { pair, serve, text: addText };
const command = commands[positionals[0] ?? ""];
if (!command) {
  console.error("Usage: node relay.ts pair <server URL> | serve | text <sender> <message>");
  process.exit(1);
}
try {
  await command();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
