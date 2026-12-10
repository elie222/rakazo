import type { KeyObject } from "node:crypto";
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  timingSafeEqual,
} from "node:crypto";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  accountDeactivated,
  isUniqueViolation,
  LOGIN_RECORD_RETENTION_MS,
  runAsSystem,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { startHourlySweep } from "../http/hourly-sweep.js";
import { readBoundedBytes } from "../http/http-body.js";
import { deliverTextedCode } from "./texted-code-delivery.js";
import type { CodeWindow, RelayRow, TextedCodeDeps } from "./texted-code-gates.js";
import { armedWindows, textedCodesOn } from "./texted-code-gates.js";

/**
 * The relay's keys, in the secret store under its owner with no Space: the key the relay signs
 * requests with, and the seed of the Ed25519 key this server signs its answers with.
 */
export const TEXTED_CODE_RELAY_KEY_KIND = "texted-code-relay-key";

const ARMED_PATH = "/api/v1/texted-codes/armed";
const CODES_PATH = "/api/v1/texted-codes/codes";
/** A request signed further from this server's clock is refused; a laptop's VM drifts after sleep. */
const MAX_CLOCK_SKEW_MS = 120_000;
/** A nonce is refused again for this long, well past the clock skew a request may have. */
const NONCE_TTL_MS = 10 * 60_000;
const MAX_BODY_BYTES = 16 * 1024;
/** Signed requests per relay per minute, counted from the nonces every API instance records. */
const REQUESTS_PER_MINUTE = 30;
/** How long `/armed` waits for a code card when the relay already has the current windows. */
const ARMED_HOLD_MS = 25_000;

/** Used texts are remembered this long; the cards they went to are long closed by then. */
const USE_RETENTION_MS = 24 * 60 * 60_000;

const sha256Hex = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const hmacHex = (key: Uint8Array, text: string) =>
  createHmac("sha256", key).update(text).digest("hex");

/** docs/texted-codes.md: what the relay signs for one request. `target` is the path and query. */
export function relayRequestSignature(
  key: Uint8Array,
  request: { method: string; target: string; ts: string; nonce: string; body: Uint8Array | string },
): string {
  const { method, target, ts, nonce, body } = request;
  return hmacHex(key, `tcr1 req\n${method}\n${target}\n${ts}\n${nonce}\n${sha256Hex(body)}`);
}

/**
 * What the server signs for one response, bound to the request's nonce, with its Ed25519 key. A
 * thief of the relay's request key alone cannot answer as the server.
 */
export function relayResponseSignature(key: KeyObject, nonce: string, body: string): string {
  return sign(null, Buffer.from(`tcr1 res\n${nonce}\n${sha256Hex(body)}`), key).toString(
    "base64url",
  );
}

/** The windows a relay already has, as it names them in `/armed?known=`. */
export function windowsDigest(windows: readonly Pick<CodeWindow, "cardId">[]): string {
  return sha256Hex(
    windows
      .map((window) => window.cardId)
      .sort()
      .join("\n"),
  );
}

// An Ed25519 private key in PKCS #8 is this prefix and then its 32-byte seed (RFC 8410).
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function signingKey(seed: Uint8Array): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
}

/** The raw 32-byte public key the relay pins, for a signing key's seed. */
export function serverPublicKey(seed: Uint8Array): Buffer {
  return createPublicKey(signingKey(seed)).export({ format: "der", type: "spki" }).subarray(-32);
}

/** A new relay's keys: the stored secret, and the pairing string shown once. */
export function newRelayKeys(relayId: string): { secret: string; pairing: string } {
  const request = randomBytes(32);
  const seed = randomBytes(32);
  return {
    secret: JSON.stringify({
      request: request.toString("base64url"),
      responseSeed: seed.toString("base64url"),
    }),
    pairing: `tcr1.${relayId}.${request.toString("base64url")}.${serverPublicKey(seed).toString("base64url")}`,
  };
}

const StoredKeys = z.object({ request: z.string(), responseSeed: z.string() });
type RelayKeys = { request: Buffer; response: KeyObject };

function parseRelayKeys(secret: string): RelayKeys | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    return null;
  }
  const stored = StoredKeys.safeParse(parsed).data;
  const request = stored && Buffer.from(stored.request, "base64url");
  const seed = stored && Buffer.from(stored.responseSeed, "base64url");
  return request?.length === 32 && seed?.length === 32
    ? { request, response: signingKey(seed) }
    : null;
}

type Authenticated = {
  relay: RelayRow;
  keys: RelayKeys;
  nonce: string;
  body: Uint8Array;
  skewMs: number;
};

/**
 * The relay routes. Nothing is told why a request failed: an unknown or disconnected relay, a
 * stale or repeated request and a bad signature all get the same 401. Every answer to a signed
 * request is signed back, so a stand-in server without the key cannot steer the relay.
 */
export function mountTextedCodeRoutes(app: Hono, deps: TextedCodeDeps) {
  // Under SYSTEM_CONTEXT_PATHS, like the webhooks: the caller is unknown until its signature names
  // the relay, and so its owner.
  const now = () => deps.now?.() ?? new Date();

  const unauthorized = (c: Context) =>
    c.json({ error: "unauthorized" }, 401, { "cache-control": "no-store" });

  async function authenticate(
    c: Context,
    method: string,
  ): Promise<Authenticated | "rate_limited" | null> {
    const relayId = c.req.header("x-tcr-relay") ?? "";
    const ts = c.req.header("x-tcr-ts") ?? "";
    const nonce = c.req.header("x-tcr-nonce") ?? "";
    const signature = c.req.header("x-tcr-sig") ?? "";
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(relayId) ||
      !/^[0-9]{1,15}$/.test(ts) ||
      !/^[0-9a-f]{32}$/.test(nonce) ||
      !/^[0-9a-f]{64}$/.test(signature)
    )
      return null;
    const at = now();
    if (Math.abs(at.getTime() - Number(ts)) > MAX_CLOCK_SKEW_MS) return null;
    const body = await readBoundedBytes(c.req.raw, MAX_BODY_BYTES, undefined, {
      preallocateFromContentLength: false,
    });
    if (!body) return null;
    const relay = await deps.prisma.textedCodeRelay.findUnique({
      where: { id: relayId },
      select: { id: true, userId: true, keySecretId: true, revokedAt: true },
    });
    if (!relay || relay.revokedAt || (await accountDeactivated(deps.prisma, relay.userId)))
      return null;
    const secret = await deps.prisma.secret.findUnique({
      where: { id: relay.keySecretId },
      select: { id: true, ciphertext: true, kind: true, userId: true, spaceId: true },
    });
    if (
      secret?.kind !== TEXTED_CODE_RELAY_KEY_KIND ||
      secret.userId !== relay.userId ||
      secret.spaceId !== null
    )
      return null;
    const keys = parseRelayKeys(await deps.secrets.load(secret.ciphertext, secret.id));
    if (!keys) return null;
    const url = new URL(c.req.url);
    const expected = relayRequestSignature(keys.request, {
      method,
      target: url.pathname + url.search,
      ts,
      nonce,
      body,
    });
    if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(signature, "hex"))) return null;
    // Recorded only once signed, so unsigned traffic cannot fill the table. Kept in the database,
    // so a request replayed to another API instance, or after a restart, still fails. Expired
    // nonces go for every relay, so a replaced or disconnected relay's do not stay behind.
    await deps.prisma.textedCodeNonce.deleteMany({ where: { expiresAt: { lt: at } } });
    // Over the limit nothing is recorded, so a relay asking too often cannot grow the table.
    if (await overLimit(relay.id)) return "rate_limited";
    try {
      await deps.prisma.textedCodeNonce.create({
        data: { relayId: relay.id, nonce, expiresAt: new Date(at.getTime() + NONCE_TTL_MS) },
      });
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
    // Left in Labs: the relay is told codes are off, and none is taken.
    const row = {
      id: relay.id,
      userId: relay.userId,
      enabled: await textedCodesOn(deps, deps.prisma, relay.userId),
    };
    // The relay's clock against this one, to read the times it reports on this server's clock.
    return { relay: row, keys, nonce, body, skewMs: at.getTime() - Number(ts) };
  }

  async function overLimit(relayId: string): Promise<boolean> {
    const recent = await deps.prisma.textedCodeNonce.count({
      where: { relayId, expiresAt: { gt: new Date(now().getTime() + NONCE_TTL_MS - 60_000) } },
    });
    return recent >= REQUESTS_PER_MINUTE;
  }

  /** The relay as it is now: a request held across a Labs switch-off or a disconnect reads as off. */
  async function currentRelay(relay: RelayRow): Promise<RelayRow> {
    const row = await deps.prisma.textedCodeRelay.findUnique({
      where: { id: relay.id },
      select: { revokedAt: true },
    });
    const enabled =
      Boolean(row && !row.revokedAt) && (await textedCodesOn(deps, deps.prisma, relay.userId));
    return { ...relay, enabled };
  }

  function signed(c: Context, auth: Authenticated, payload: Record<string, unknown>) {
    const body = JSON.stringify({ relayId: auth.relay.id, userId: auth.relay.userId, ...payload });
    return c.body(body, 200, {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-tcr-sig": relayResponseSignature(auth.keys.response, auth.nonce, body),
    });
  }

  const route = (
    method: "GET" | "POST",
    path: string,
    handle: (auth: Authenticated, c: Context) => Promise<Record<string, unknown>>,
  ) =>
    app.on(method, path, async (c) => {
      let auth: Authenticated | "rate_limited" | null;
      try {
        auth = await authenticate(c, method);
      } catch (error) {
        if (error instanceof SecretStoreUnavailableError)
          return c.json({ error: "unavailable" }, 503);
        throw error;
      }
      if (!auth) return unauthorized(c);
      if (auth === "rate_limited") return c.json({ error: "rate_limited" }, 429);
      return signed(c, auth, await handle(auth, c));
    });

  /**
   * The cards to read texts for. Answered at once when they differ from the ones the relay names
   * in `known`; otherwise held until one of the person's runs opens a code card, the relay is
   * switched or replaced, or ARMED_HOLD_MS, so a relay asks again only when there may be something
   * new, and never in a loop.
   */
  route("GET", ARMED_PATH, async ({ relay }, c) => {
    // The cards, then the relay as it is now: a switch-off or disconnect at any point in between
    // reads as off, with no cards.
    const read = async () => {
      // Too many bot messages to tell which cards are open: none is armed.
      const windows = (await armedWindows(deps.prisma, relay, now())) ?? [];
      const current = await currentRelay(relay);
      return { enabled: current.enabled, windows: current.enabled ? windows : [] };
    };
    const watch = await deps.events.watchCodeCards?.(relay.userId);
    try {
      const first = await read();
      // A relay that is off has no windows, so once it knows that it is held like any other.
      if (!watch || c.req.query("known") !== windowsDigest(first.windows)) return first;
      await watch.wait(ARMED_HOLD_MS, c.req.raw.signal);
      return await read();
    } finally {
      await watch?.close();
    }
  });

  route("POST", CODES_PATH, async ({ relay, body, skewMs }) => {
    let delivery: unknown;
    try {
      delivery = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      // Not JSON, or not UTF-8: refused below as invalid.
      delivery = undefined;
    }
    return deliverTextedCode(deps, relay, delivery, skewMs);
  });
}

/**
 * Deletes, hourly, what texted codes keep past its time (docs/texted-codes.md, Storage), also for
 * a person whose relay sends nothing more: used texts after a day, expired nonces, and the logins
 * and steps a code could follow after an hour.
 */
export function startTextedCodeSweep(
  prisma: Pick<
    PrismaClient,
    "textedCodeUse" | "textedCodeNonce" | "runLoginFill" | "runBrowserAct"
  >,
) {
  return startHourlySweep(
    () =>
      runAsSystem("delete expired texted-code records", async () => {
        const now = Date.now();
        const logins = new Date(now - LOGIN_RECORD_RETENTION_MS);
        await prisma.textedCodeUse.deleteMany({
          where: { usedAt: { lt: new Date(now - USE_RETENTION_MS) } },
        });
        await prisma.textedCodeNonce.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
        await prisma.runLoginFill.deleteMany({ where: { filledAt: { lt: logins } } });
        await prisma.runBrowserAct.deleteMany({ where: { at: { lt: logins } } });
      }),
    (error) => getLogger().error("texted code records not deleted", error),
  );
}
