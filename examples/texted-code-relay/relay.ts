// An example texted-code relay for trying Rakazo's texted codes (docs/texted-codes.md). Instead of
// reading a phone's messages, it reads texts you add with `node relay.ts text`, so it is for trying
// the feature only. Node 24 runs it as is: `node relay.ts serve`.

import { createHash, createHmac, createPublicKey, randomBytes, verify } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { readText } from "./read-text.ts";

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
  code: string;
  msgRef: string;
  senderId: string;
  messageTime: string;
  method: "origin_bound" | "generic";
  boundHost?: string;
  iframeHost?: string;
};

const ARMED = "/api/v1/texted-codes/armed";
const CODES = "/api/v1/texted-codes/codes";
/** Longer than the server holds `/armed` (25 seconds). */
const ARMED_TIMEOUT_MS = 40_000;
const RETRY_MS = 5_000;
/** Tries to send one text's code, a few seconds apart, well within the card's ten minutes. */
const DELIVERY_ATTEMPTS = 3;
/** One try that gets no answer in this time is given up, so the texts after it are not held. */
const DELIVERY_TIMEOUT_MS = 15_000;
/** The server takes a relay whose clock is this far off, and reads a text's time on its own. */
const CLOCK_SLACK_MS = 120_000;
/** A card takes a code for ten minutes, so a text older than that fits none that opens later. */
const UNMATCHED_MS = 10 * 60_000;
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

/** The open card a text is for: the one on its host, else the newest one it fits in time. */
function cardFor(
  windows: readonly Window[],
  text: Text,
  read: NonNullable<ReturnType<typeof readText>>,
): Window | undefined {
  const at = Date.parse(text.at);
  // The newest card open when the text came, for a site-bound code on its host only.
  const newest = (slack: number) =>
    windows
      .filter(
        (window) =>
          (read.method !== "origin_bound" || new URL(window.origin).hostname === read.boundHost) &&
          Date.parse(window.since) - slack <= at &&
          at <= Date.parse(window.until) + slack,
      )
      .sort((a, b) => Date.parse(b.since) - Date.parse(a.since))[0];
  // On this device's clock first, then allowing for it being off from the server's.
  return newest(0) ?? newest(CLOCK_SLACK_MS);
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
  if (response.status !== 200) {
    await response.body?.cancel();
    return { status: response.status };
  }
  const text = await boundedText(response);
  if (text === undefined) throw new Error("The answer was too large.");
  // An answer this server's key did not sign, for this request and this relay, is ignored.
  const serverKey = Buffer.from(config.serverKey, "base64url");
  const signed = answerSigned(serverKey, nonce, text, response.headers.get("x-tcr-sig") ?? "");
  const json = signed ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  if (!json || json.relayId !== config.relayId)
    throw new Error("The answer was not signed by the paired server.");
  return { status: 200, json };
}

/** An answer's text, read only up to ANSWER_MAX_BYTES whatever length it declares. */
async function boundedText(response: Response): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    // Leaving the loop cancels the rest of the answer.
    if (bytes > ANSWER_MAX_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

let windows: Window[] = [];
/** Whether texted codes are on in Labs, as the server last said: unknown until it answers. */
let enabled: boolean | undefined;
/** Texts with a code that no open card fitted yet, tried again whenever the cards change. */
let unmatched: Text[] = [];
const stillFits = (text: Text) => Date.now() - Date.parse(text.at) < UNMATCHED_MS;

async function watchCards(config: Config, onChange: () => void): Promise<never> {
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
      enabled = answer.json?.enabled === true;
      // Off, the relay holds no codes: nothing read meanwhile waits for a card later.
      if (!enabled) unmatched = [];
      const next = (enabled ? answer.json?.windows : []) as Window[];
      const changed = windowsDigest(next) !== windowsDigest(windows);
      windows = next;
      if (changed) {
        console.log(`open code cards: ${next.length}`);
        onChange();
      }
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
  // A text that could approve a payment, a new device or a reset is left to the person: its code
  // never leaves the device.
  if (read.sensitive) return console.log(`text from ${text.sender}: kept for you to read`);
  // The server types a site-bound code only on the text's own host, so one for a page embedded
  // from another host stays on the device.
  if (read.method === "origin_bound" && (read.iframeHost ?? read.boundHost) !== read.boundHost)
    return console.log(`text from ${text.sender}: for an embedded page, kept for you to type`);
  if (enabled === false) return console.log(`text from ${text.sender}: texted codes are off`);
  const card = cardFor(windows, text, read);
  if (!card) {
    // The site may text the code before the bot's card opens, or before the relay has the cards.
    unmatched = [...unmatched.filter(stillFits), text];
    return console.log(`text from ${text.sender}: no open code card for it yet`);
  }
  const refKey = Buffer.from(config.refKey, "base64url");
  const delivery: Delivery = {
    cardId: card.cardId,
    code: read.code,
    msgRef: hmacHex(refKey, `${text.sender}\n${text.at}\n${text.text}`),
    senderId: text.sender,
    messageTime: new Date(text.at).toISOString(),
    method: read.method,
    ...(read.method === "origin_bound"
      ? { boundHost: read.boundHost, ...(read.iframeHost ? { iframeHost: read.iframeHost } : {}) }
      : {}),
  };
  const body = JSON.stringify(delivery);
  let answer: Awaited<ReturnType<typeof signedRequest>> | undefined;
  // A lost connection, or a server that is busy or asks the relay to slow down, is tried again;
  // a signed answer or a refusal is final. A repeat of a code that did arrive is refused as used.
  for (let attempt = 1; attempt <= DELIVERY_ATTEMPTS; attempt++) {
    try {
      answer = await signedRequest(
        config,
        "POST",
        CODES,
        body,
        AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      );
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

/** The inbox holds whole texts, codes included, so only its owner may read it, however made. */
function privateInbox() {
  if (!existsSync(options.inbox)) writeFileSync(options.inbox, "", { mode: 0o600 });
  chmodSync(options.inbox, 0o600);
}

/** Each text added to the inbox from now on, in order. */
function followInbox(onText: (text: Text) => void) {
  privateInbox();
  let done = readFileSync(options.inbox, "utf8").split("\n").length - 1;
  const readNew = () => {
    const lines = readFileSync(options.inbox, "utf8").split("\n").slice(0, -1);
    for (const line of lines.slice(done)) onText(JSON.parse(line) as Text);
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
  // Codes travel in the request body: only over HTTPS, or to this machine for a local server.
  const { protocol, hostname } = new URL(server);
  if (protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname))
    throw new Error("The server URL must start with https://.");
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
  const [, sender, ...rest] = positionals;
  if (!sender || rest.length) throw new Error("Usage: node relay.ts text <sender> < message");
  // Read in, not given as an argument, so the code stays out of the shell's history.
  const message = readFileSync(0, "utf8").trim();
  if (!message) throw new Error("No text: type or paste it, then press Ctrl-D.");
  const text: Text = { sender, text: message, at: new Date().toISOString() };
  privateInbox();
  appendFileSync(options.inbox, `${JSON.stringify(text)}\n`);
}

async function serve() {
  const config = readConfig();
  // One text at a time, new ones and those tried again alike.
  let queue = Promise.resolve();
  const handle = (text: Text) => {
    queue = queue.then(() => deliver(config, text)).catch(console.error);
  };
  followInbox(handle);
  console.log(`Reading texts added to ${options.inbox}.`);
  await watchCards(config, () => {
    const again = unmatched.filter(stillFits);
    unmatched = [];
    for (const text of again) handle(text);
  });
}

const commands: Record<string, () => unknown> = { pair, serve, text: addText };
const command = commands[positionals[0] ?? ""];
if (!command) {
  console.error("Usage: node relay.ts pair <server URL> | serve | text <sender>");
  process.exit(1);
}
try {
  await command();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
