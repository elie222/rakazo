import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import path from "node:path";
import type { LocalMcpHost, LocalMcpPrompts } from "@rakazo/adapters/local-mcp-host";
import { createLocalMcpHost, localMcpSearchPath } from "@rakazo/adapters/local-mcp-host";
import type { UserDeviceClientOptions } from "@rakazo/adapters/user-device-client";
import type {
  BrowserEgressConsentProof,
  RakazoDesktopDevice,
  UserDevicePairRequest,
  UserDevicePairResponse,
} from "@rakazo/contracts";
import {
  BOT_NAME_MAX_LENGTH,
  BROWSER_EGRESS_BOTS_PATH,
  BrowserEgressConsent,
  BrowserEgressHosts,
  USER_DEVICE_PAIR_PATH,
  USER_DEVICE_PATH,
  USER_DEVICE_SESSION_PATH,
} from "@rakazo/contracts";
import { secureHttpOrigin } from "@rakazo/contracts/network-host";
import {
  ClientError,
  isRetryableError,
  parseRetryAfter,
  readBoundedJsonResponse,
  retry,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { readPrivateFile, writePrivateFile } from "../setup/setup-store.js";

export interface DeviceTokenCipher {
  available(): Promise<boolean>;
  encrypt(value: string): Promise<Buffer>;
  decrypt(value: Buffer): Promise<string>;
}

// A replacement must see the previous connection's final token and consent together.
const closingWrites = new Map<string, Promise<void>>();
// Cleanup removes prior proofs in this file's directory, even across window replacements.
const egressSaves = new Map<string, Promise<boolean>>();

const MAX_DEVICE_FILE_BYTES = 8 * 1024;
const MAX_LOCAL_MCP_BYTES = 64 * 1024 * 1024;
const MAX_TOKEN_LENGTH = 1024;
const BROWSER_EGRESS_CHANGED = "Browser routing changed. Try again.";

export interface PairedDevice {
  token: string;
  deviceId: string | null;
  /** The account it was paired for; null when paired before the server reported it. */
  userId: string | null;
}

/** Only the native prompt sets "allowed". */
export type DeviceConsent = "allowed" | "declined";

/** "allowed" holds only for the account it was given for. */
export interface SavedConsent {
  consent: DeviceConsent;
  userId: string | null;
}

const optionalString = (value: unknown) => (typeof value === "string" ? value : null);

function deviceKey(origin: string) {
  return createHash("sha256").update(origin).digest("hex").slice(0, 32);
}

export function remoteComputerRoot(userDataDir: string, origin: string) {
  return path.join(userDataDir, "computers", "servers", deviceKey(origin));
}

function deviceFile(userDataDir: string, origin: string, suffix = "") {
  const key = deviceKey(origin);
  return path.join(userDataDir, "devices", `${key}${suffix}.json`);
}

export async function readPairedDevice(
  userDataDir: string,
  origin: string,
  cipher: DeviceTokenCipher,
): Promise<PairedDevice | null> {
  const raw = await readPrivateFile(deviceFile(userDataDir, origin), MAX_DEVICE_FILE_BYTES);
  if (raw === null) return null;
  try {
    const saved = JSON.parse(raw);
    if (saved?.origin !== origin || typeof saved.token !== "string") return null;
    const token = await cipher.decrypt(Buffer.from(saved.token, "base64"));
    if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
    return {
      token,
      deviceId: optionalString(saved.deviceId),
      userId: optionalString(saved.userId),
    };
  } catch {
    return null;
  }
}

export async function savePairedDevice(
  userDataDir: string,
  origin: string,
  device: PairedDevice,
  cipher: DeviceTokenCipher,
): Promise<void> {
  if (!(await cipher.available())) throw new Error("Secure storage is unavailable");
  const file = deviceFile(userDataDir, origin);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = (await cipher.encrypt(device.token)).toString("base64");
  await writePrivateFile(
    file,
    JSON.stringify({ origin, token, deviceId: device.deviceId, userId: device.userId }),
  );
}

export async function deletePairedDevice(userDataDir: string, origin: string): Promise<void> {
  await rm(deviceFile(userDataDir, origin), { force: true });
}

export async function readDeviceConsent(
  userDataDir: string,
  origin: string,
): Promise<SavedConsent | null> {
  const raw = await readPrivateFile(
    deviceFile(userDataDir, origin, ".consent"),
    MAX_DEVICE_FILE_BYTES,
  );
  try {
    const saved = raw === null ? null : JSON.parse(raw);
    if (saved?.origin !== origin) return null;
    // Versions before accounts were saved also wrote "declined" when the server ended a pairing,
    // so that answer may not be the person's: ask again.
    if (saved.consent === "declined" && !("userId" in saved)) return null;
    return saved.consent === "allowed" || saved.consent === "declined"
      ? { consent: saved.consent, userId: optionalString(saved.userId) }
      : null;
  } catch {
    return null;
  }
}

export async function saveDeviceConsent(
  userDataDir: string,
  origin: string,
  { consent, userId }: SavedConsent,
): Promise<void> {
  const file = deviceFile(userDataDir, origin, ".consent");
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writePrivateFile(file, JSON.stringify({ origin, consent, userId }));
}

/** Approved local tool servers, encrypted like the pairing token. */
function localMcpStorage(file: string, cipher: DeviceTokenCipher) {
  return {
    async read() {
      const sealed = await readPrivateFile(file, MAX_LOCAL_MCP_BYTES);
      if (sealed === null) return null;
      try {
        return await cipher.decrypt(Buffer.from(sealed, "base64"));
      } catch {
        return null;
      }
    },
    async write(contents: string) {
      if (!(await cipher.available())) throw new Error("Secure storage is unavailable");
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writePrivateFile(file, (await cipher.encrypt(contents)).toString("base64"));
    },
  };
}

export async function deviceName(platform = process.platform): Promise<string> {
  const fallback = hostname().replace(/\.local$/, "") || "Computer";
  if (platform !== "darwin") return fallback.slice(0, 128);
  const friendly = await new Promise<string>((resolve) => {
    execFile("/usr/sbin/scutil", ["--get", "ComputerName"], { timeout: 2_000 }, (error, stdout) =>
      resolve(error ? "" : stdout.trim()),
    );
  });
  return (friendly || fallback).slice(0, 128);
}

/**
 * Connects this computer to the remote server the app shows. Pairing and connecting grant
 * nothing: every request waits for this computer's consent for that server, which only the
 * native prompt gives. The token and the consent stay in the main process and app-private storage.
 */
export function createUserDeviceAccess(deps: {
  userDataDir: string;
  cipher: DeviceTokenCipher;
  isActive?: () => boolean;
  device: () => Promise<UserDevicePairRequest>;
  /** The native consent prompt. Resolves true only when the person clicks Allow. */
  confirm: (host: string) => Promise<boolean>;
  confirmBrowserEgress?: (
    server: string,
    botName: string,
    hosts: readonly string[],
  ) => Promise<boolean>;
  /** The native import and approval prompts for tool servers on this computer. */
  localMcpPrompts?: (host: string) => LocalMcpPrompts;
  onLocalMcpChange?: () => void;
  /** Optional screen setup follows the persisted consent, including consent asked by a bot. */
  prepareAccess?: (valid: () => boolean) => Promise<void>;
  serverHeaders: (url: string) => Record<string, string>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  connect: (
    origin: string,
    token: string,
    events: Pick<
      UserDeviceClientOptions,
      "onRevoked" | "authorize" | "serverHeaders" | "browserEgress" | "localMcp"
    >,
  ) => { close(): void; cancelAll(): void };
}) {
  const isActive = deps.isActive ?? (() => true);
  let current: string | null = null;
  let loading = false;
  let generation = 0;
  let client:
    | {
        origin: string;
        token: string;
        signal: AbortSignal;
        localMcp?: LocalMcpHost;
        close(): void;
        cancelAll(): void;
      }
    | undefined;
  const paired = new Map<string, Omit<PairedDevice, "token">>();
  const consent = new Map<string, SavedConsent | null>();
  /** Bumped on every consent change, so a prompt answered after one is ignored. */
  const changes = new Map<string, number>();
  const consentSaves = new Map<string, Promise<void>>();
  const unavailable = new Set<string>();
  const prompts = new Map<string, Promise<boolean>>();
  const pairings = new Map<string, Promise<void>>();
  const pairingKeys = new Map<string, string>();
  const pairingRetryAfter = new Map<string, number>();
  /** Saved tokens not yet tied to a sign-in this launch; pairings from before that was recorded. */
  const untied = new Map<string, string>();
  const tying = new Map<string, { again: boolean }>();
  /** A revoked token's file deletion, which a new pairing's save must follow. */
  const removals = new Map<string, Promise<void>>();
  const egressLifetimes = new Map<
    string,
    { committedKey?: string; controllers: Map<string, AbortController> }
  >();
  const egressChanges = new Map<string, number>();
  const egressActivations = new Map<string, AbortController>();

  function egressFile(origin: string, userId: string | null, deviceId: string, botId: string) {
    // The server binds the device ID to its account even when an older pairing lacks a cached user ID.
    const scope = createHash("sha256")
      .update(JSON.stringify([userId, deviceId, botId]))
      .digest("hex");
    return deviceFile(deps.userDataDir, origin, `.egress-${scope}`);
  }

  function browserApprovalKey(hosts: readonly string[], proof: BrowserEgressConsentProof) {
    return createHash("sha256")
      .update(JSON.stringify([proof.expectedRevision, proof.nonce, [...new Set(hosts)].sort()]))
      .digest("hex");
  }

  function browserApprovalLifetimes(file: string) {
    let lifetimes = egressLifetimes.get(file);
    if (!lifetimes) {
      lifetimes = { controllers: new Map() };
      egressLifetimes.set(file, lifetimes);
    }
    return lifetimes;
  }

  function abortBrowserApprovals() {
    for (const { controllers } of egressLifetimes.values()) {
      for (const controller of controllers.values()) controller.abort();
    }
    egressLifetimes.clear();
  }

  function disconnect() {
    client?.close();
    client = undefined;
    egressChanges.clear();
    abortBrowserApprovals();
  }

  /** Approvals belong to one account, so a pairing that never learned its account has none. */
  function localMcpHost(origin: string) {
    const { userId, deviceId } = paired.get(origin) ?? {};
    if (!deps.localMcpPrompts || !userId || !deviceId) return undefined;
    const home = homedir();
    return createLocalMcpHost({
      identity: { userId, deviceId },
      storage: localMcpStorage(deviceFile(deps.userDataDir, origin, ".local-mcp"), deps.cipher),
      prompts: deps.localMcpPrompts(new URL(origin).host),
      onChange: deps.onLocalMcpChange,
      system: {
        platform: process.platform,
        home,
        searchPath: localMcpSearchPath(process.env.PATH ?? "", home, process.platform),
      },
    });
  }

  function start(origin: string, token: string) {
    disconnect();
    const lifetime = new AbortController();
    const localMcp = localMcpHost(origin);
    const active = {
      origin,
      token,
      localMcp,
      signal: lifetime.signal,
      close() {
        lifetime.abort();
        connection.close();
      },
      cancelAll: () => connection.cancelAll(),
    };
    const connection = deps.connect(origin, token, {
      serverHeaders: deps.serverHeaders,
      // Each server has its own approval, so this needs no command access, only that it isn't off.
      localMcp: localMcp && {
        ...localMcp,
        authorize: () =>
          client === active &&
          current === origin &&
          isActive() &&
          consent.get(origin)?.consent !== "declined",
      },
      onRevoked: (reason) => {
        lifetime.abort();
        if (client === active) client = undefined;
        paired.delete(origin);
        untied.delete(origin);
        removals.set(
          origin,
          deletePairedDevice(deps.userDataDir, origin).catch(() => undefined),
        );
        // Signing out ends the pairing but keeps the answer for that account's next sign-in;
        // a prompt still open belongs to the ended sign-in. Removed or rejected otherwise:
        // stay unpaired until turned back on.
        if (reason !== "session-ended") {
          void decide(origin, "declined").catch(() => undefined);
          void bestEffort(
            "forget local tool servers",
            rm(deviceFile(deps.userDataDir, origin, ".local-mcp"), { force: true }),
          );
          return;
        }
        changes.set(origin, (changes.get(origin) ?? 0) + 1);
        // Whoever signed in next may have loaded the page before this arrived.
        if (current === origin) void pair();
      },
      authorize: async (lifecycle) => {
        if (client !== active) return false;
        // A consented server can still stop its own work after focus moves.
        if (lifecycle && isAllowed(origin)) return true;
        return isActive() && (await authorize(origin)) && client === active && isActive();
      },
      browserEgress: async (botId, approvedHosts, proof) => {
        const device = paired.get(origin);
        if (
          !isActive() ||
          !device?.deviceId ||
          origin !== current ||
          consent.get(origin)?.consent === "declined"
        )
          return undefined;
        const file = egressFile(origin, device.userId, device.deviceId, botId);
        const consentChange = changes.get(origin);
        const committedBeforeRead = egressLifetimes.get(file)?.committedKey;
        const key = browserApprovalKey(approvedHosts, proof);
        const raw = await readPrivateFile(
          path.join(`${file}.approvals`, key),
          MAX_DEVICE_FILE_BYTES,
        );
        if (
          raw === null ||
          !isActive() ||
          client !== active ||
          egressActivations.get(key)?.signal.aborted ||
          consentChange !== changes.get(origin) ||
          paired.get(origin) !== device ||
          consent.get(origin)?.consent === "declined"
        )
          return undefined;
        const hosts = BrowserEgressHosts.safeParse(JSON.parse(raw)).data;
        if (!hosts || browserApprovalKey(hosts, proof) !== key) return undefined;
        const lifetimes = browserApprovalLifetimes(file);
        if (lifetimes.committedKey !== committedBeforeRead && lifetimes.committedKey !== key)
          return undefined;
        let controller = lifetimes.controllers.get(key);
        if (!controller) {
          controller = new AbortController();
          lifetimes.controllers.set(key, controller);
        }
        return { hosts: new Set(hosts), signal: controller.signal };
      },
    });
    client = active;
  }

  function isAllowed(origin: string) {
    const choice = consent.get(origin);
    const device = paired.get(origin);
    return choice?.consent === "allowed" && device !== undefined && choice.userId === device.userId;
  }

  async function decide(origin: string, choice: DeviceConsent) {
    const previous = consent.get(origin);
    const saved = { consent: choice, userId: paired.get(origin)?.userId ?? null };
    consent.set(origin, saved);
    changes.set(origin, (changes.get(origin) ?? 0) + 1);
    if (choice === "declined" && origin === current) {
      for (const activation of egressActivations.values()) activation.abort();
      abortBrowserApprovals();
    }
    const previousWrite =
      consentSaves.get(origin) ?? closingWrites.get(deviceFile(deps.userDataDir, origin));
    const save = (previousWrite ?? Promise.resolve()).then(() =>
      saveDeviceConsent(deps.userDataDir, origin, saved).catch(async (error) => {
        if (choice === "allowed" && consent.get(origin) === saved) {
          if (previous?.consent === "declined") consent.set(origin, previous);
          else consent.delete(origin);
        }
        // An earlier "allowed" left on disk would be honoured on the next launch.
        if (choice === "declined")
          await rm(deviceFile(deps.userDataDir, origin, ".consent"), { force: true }).catch(
            () => undefined,
          );
        throw error;
      }),
    );
    consentSaves.set(
      origin,
      save.catch(() => undefined),
    );
    await save;
  }

  function ask(origin: string) {
    let prompt = prompts.get(origin);
    if (!prompt) {
      prompt = deps
        .confirm(new URL(origin).host)
        .catch(() => false)
        .finally(() => prompts.delete(origin));
      prompts.set(origin, prompt);
    }
    return prompt;
  }

  async function authorize(origin: string) {
    if (consent.get(origin)?.consent === "declined") return false;
    await consentSaves.get(origin);
    if (consent.get(origin)?.consent === "declined") return false;
    if (!isActive()) return false;
    if (isAllowed(origin)) return true;
    const seen = changes.get(origin);
    const selection = generation;
    const answer = await ask(origin);
    // Focus gates execution, but the answer belongs to this pairing until it ends.
    if (selection !== generation || current !== origin) return false;
    // Turned off, revoked, or already answered while the prompt was open.
    if (changes.get(origin) !== seen) {
      await consentSaves.get(origin);
      return isAllowed(origin);
    }
    await decide(origin, answer ? "allowed" : "declined");
    if (answer && isActive() && current === origin && isAllowed(origin) && deps.prepareAccess)
      void bestEffort(
        "prepare computer app control",
        deps.prepareAccess(() => isActive() && current === origin && isAllowed(origin)),
      );
    return answer && current === origin && isAllowed(origin);
  }

  function pair() {
    const origin = current;
    if (origin === null || loading) return Promise.resolve();
    void tieToSignIn(origin);
    if (consent.get(origin)?.consent === "declined") return Promise.resolve();
    return pairOnce(origin);
  }

  /**
   * Retries on each sign-in until the server ties it; already tied, the server leaves it alone.
   * A sign-in during a request asks again once that request ends.
   */
  async function tieToSignIn(origin: string) {
    const running = tying.get(origin);
    if (running) {
      running.again = true;
      return;
    }
    const state = { again: false };
    tying.set(origin, state);
    try {
      for (;;) {
        const token = untied.get(origin);
        if (!token) return;
        state.again = false;
        if (await requestTie(origin, token)) {
          if (untied.get(origin) === token) untied.delete(origin);
          return;
        }
        if (!state.again) return;
      }
    } finally {
      tying.delete(origin);
    }
  }

  async function requestTie(origin: string, token: string) {
    try {
      const response = await deps.fetch(new URL(USER_DEVICE_SESSION_PATH, origin).href, {
        method: "POST",
        credentials: "include",
        headers: { ...deps.serverHeaders(origin), authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      return response.status === 204;
    } catch {
      return false;
    }
  }

  function pairOnce(origin: string) {
    if (paired.has(origin) || unavailable.has(origin)) return Promise.resolve();
    if ((pairingRetryAfter.get(origin) ?? 0) > Date.now()) return Promise.resolve();
    let pairing = pairings.get(origin);
    if (!pairing) {
      pairing = pairWith(origin).finally(() => pairings.delete(origin));
      pairings.set(origin, pairing);
    }
    return pairing;
  }

  async function pairWith(origin: string) {
    if (!(await deps.cipher.available())) {
      unavailable.add(origin);
      return;
    }
    let device: PairedDevice;
    let pairingKey = pairingKeys.get(origin);
    if (!pairingKey) {
      pairingKey = randomBytes(32).toString("hex");
      pairingKeys.set(origin, pairingKey);
    }
    try {
      const response = await deps.fetch(new URL(USER_DEVICE_PAIR_PATH, origin).href, {
        method: "POST",
        credentials: "include",
        headers: { ...deps.serverHeaders(origin), "content-type": "application/json" },
        body: JSON.stringify({ ...(await deps.device()), pairingKey }),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        // A server error, timeout or rate limit can clear up, so a later page load asks again; any
        // other answer won't change on retry. Signed out (401): the next load after sign-in retries.
        if (isRetryableError({ status: response.status })) {
          pairingRetryAfter.set(
            origin,
            Date.now() + (parseRetryAfter(response.headers.get("retry-after")) ?? 5_000),
          );
        } else {
          if (response.status !== 401) unavailable.add(origin);
          pairingRetryAfter.delete(origin);
          pairingKeys.delete(origin);
        }
        return;
      }
      const body = (await response.json()) as Partial<
        Record<keyof UserDevicePairResponse, unknown>
      >;
      if (
        typeof body?.token !== "string" ||
        body.token.length === 0 ||
        body.token.length > MAX_TOKEN_LENGTH ||
        typeof body.deviceId !== "string"
      ) {
        pairingKeys.delete(origin);
        unavailable.add(origin);
        return;
      }
      device = { token: body.token, deviceId: body.deviceId, userId: optionalString(body.userId) };
    } catch {
      pairingRetryAfter.set(origin, Date.now() + 5_000);
      return;
    }
    pairingRetryAfter.delete(origin);
    try {
      await removals.get(origin);
      await savePairedDevice(deps.userDataDir, origin, device, deps.cipher);
    } catch {
      // A token that cannot be kept must not stay valid on the server.
      await revokeToken(origin, device.token);
      pairingKeys.delete(origin);
      unavailable.add(origin);
      return;
    }
    pairingKeys.delete(origin);
    paired.set(origin, { deviceId: device.deviceId, userId: device.userId });
    if (current === origin) start(origin, device.token);
  }

  async function revokeToken(origin: string, token: string) {
    try {
      const response = await deps.fetch(new URL(`${USER_DEVICE_PATH}/self`, origin).href, {
        method: "DELETE",
        credentials: "omit",
        headers: { ...deps.serverHeaders(origin), authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
    } catch {
      /* The local token is deleted regardless. */
    }
  }

  async function browserEgressConsent(origin: string, botId: string) {
    const connection = client;
    if (connection?.origin !== origin) return null;
    const url = new URL(`${BROWSER_EGRESS_BOTS_PATH}/${encodeURIComponent(botId)}`, origin).href;
    const requestHeaders = () => ({
      ...deps.serverHeaders(url),
      authorization: `Bearer ${connection.token}`,
    });
    const readConsent = async () => {
      const signal = AbortSignal.any([connection.signal, AbortSignal.timeout(5_000)]);
      const response = await deps.fetch(url, {
        credentials: "include",
        headers: requestHeaders(),
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      return BrowserEgressConsent.safeParse(
        await readBoundedJsonResponse(response, MAX_DEVICE_FILE_BYTES, signal),
      ).data;
    };
    const bot = await readConsent();
    if (!bot) return null;
    const name = bot.name
      .replace(/\s+/g, " ")
      .replace(/\p{Bidi_Control}/gu, "")
      .trim()
      .slice(0, BOT_NAME_MAX_LENGTH);
    if (!name) return null;
    return {
      name,
      revision: bot.revision,
      async activate(hosts: string[], proof: BrowserEgressConsentProof, signal: AbortSignal) {
        const lifetime = AbortSignal.any([connection.signal, signal]);
        const body = JSON.stringify({ hosts, ...proof });
        const status = await retry(
          async () => {
            const result = await deps.fetch(url, {
              method: "POST",
              credentials: "include",
              headers: {
                ...requestHeaders(),
                "content-type": "application/json",
              },
              body,
              redirect: "error",
              signal: AbortSignal.any([lifetime, AbortSignal.timeout(5_000)]),
            });
            await result.body?.cancel();
            if (result.status >= 500) throw new Error("Could not activate browser routing.");
            return result.status;
          },
          { attempts: 2, delayMs: 0, retryable: () => true, signal: lifetime },
        );
        if (status === 409) throw new ClientError("CONFLICT", BROWSER_EGRESS_CHANGED);
        if (status === 403)
          throw new ClientError("FORBIDDEN", "Confirm browser routing on the paired computer.");
        if (status < 200 || status >= 300) throw new Error("Could not activate browser routing.");
      },
      async withdraw(proof: BrowserEgressConsentProof) {
        const response = await deps.fetch(url, {
          method: "DELETE",
          credentials: "include",
          headers: {
            ...requestHeaders(),
            "content-type": "application/json",
          },
          body: JSON.stringify(proof),
          redirect: "error",
          signal: AbortSignal.any([connection.signal, AbortSignal.timeout(5_000)]),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error("Could not withdraw browser routing approval.");
      },
    };
  }

  return {
    async setBrowserEgress(origin: string, botId: string, hosts: string[]) {
      const device = paired.get(origin);
      if (origin !== current || !device?.deviceId) {
        throw new ClientError("BAD_REQUEST", "Pair this computer in Computers settings first.");
      }
      const file = egressFile(origin, device.userId, device.deviceId, botId);
      const generation = (egressChanges.get(file) ?? 0) + 1;
      egressChanges.set(file, generation);
      const connection = client;
      const consentChange = changes.get(origin);
      const canActivate = () =>
        client === connection &&
        paired.get(origin) === device &&
        current === origin &&
        egressChanges.get(file) === generation &&
        changes.get(origin) === consentChange;
      if (consent.get(origin)?.consent === "declined")
        throw new ClientError("FORBIDDEN", "Allow bot access in Computers settings first.");
      const approval = await browserEgressConsent(origin, botId);
      if (!canActivate()) throw new ClientError("CONFLICT", BROWSER_EGRESS_CHANGED);
      if (!approval)
        throw new ClientError(
          "BAD_REQUEST",
          "This computer could not verify the bot for browser routing.",
        );
      if (!isActive()) return null;
      if (!(await deps.confirmBrowserEgress?.(new URL(origin).host, approval.name, hosts)))
        return null;
      if (consent.get(origin)?.consent === "declined")
        throw new ClientError("FORBIDDEN", "Allow bot access in Computers settings first.");
      if (!canActivate()) throw new ClientError("CONFLICT", BROWSER_EGRESS_CHANGED);
      const previous = egressSaves.get(file);
      const save = (async () => {
        if (previous) await bestEffort("previous browser route approval", previous);
        const directory = `${file}.approvals`;
        if (!canActivate()) return false;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const proof = { expectedRevision: approval.revision, nonce: randomUUID() };
        const key = browserApprovalKey(hosts, proof);
        const proofFile = path.join(directory, key);
        await writePrivateFile(proofFile, JSON.stringify(hosts));
        if (!canActivate()) {
          await bestEffort("remove the unsent browser approval", rm(proofFile, { force: true }));
          return false;
        }
        const activation = new AbortController();
        egressActivations.set(key, activation);
        try {
          await approval.activate(hosts, proof, activation.signal);
          if (activation.signal.aborted) return false;
          await bestEffort(
            "remove earlier browser approvals",
            (async () => {
              const earlier = (await readdir(directory)).filter((entry) => entry !== key);
              await Promise.all(
                earlier.map((entry) => rm(path.join(directory, entry), { force: true })),
              );
              await rm(file, { force: true });
            })(),
          );
          if (activation.signal.aborted) return false;
          if (client === connection) {
            const lifetimes = browserApprovalLifetimes(file);
            lifetimes.committedKey = key;
            for (const [prior, controller] of lifetimes.controllers) {
              if (prior === key) continue;
              controller.abort();
              lifetimes.controllers.delete(prior);
            }
          }
          return canActivate();
        } catch (error) {
          if (activation.signal.aborted) return false;
          // A replay of a committed save succeeds. A conflict rules out a live approval for this nonce.
          if (error instanceof ClientError && error.kind === "CONFLICT") {
            await bestEffort(
              "remove the rejected browser approval",
              rm(proofFile, { force: true }),
            );
          }
          throw error;
        } finally {
          if (activation.signal.aborted) {
            await Promise.all([
              bestEffort("withdraw the browser routing save", approval.withdraw(proof)),
              bestEffort("remove the withdrawn browser approval", rm(proofFile, { force: true })),
            ]);
          }
          egressActivations.delete(key);
        }
      })();
      egressSaves.set(file, save);
      try {
        if (await save) return device.deviceId;
        throw new ClientError("CONFLICT", BROWSER_EGRESS_CHANGED);
      } finally {
        if (egressSaves.get(file) === save) egressSaves.delete(file);
      }
    },
    /** Switches to a server origin (or none), connecting or pairing unless this computer declined it. */
    async select(origin: string | null) {
      origin = secureHttpOrigin(origin ?? undefined);
      if (origin === current) return;
      const selection = ++generation;
      disconnect();
      current = origin;
      if (origin === null) return;
      // Revocation remains available while a replacement waits for the original token.
      loading = true;
      const closing = closingWrites.get(deviceFile(deps.userDataDir, origin));
      if (closing) await closing;
      if (selection !== generation) return;
      const [device, choice] = await Promise.all([
        readPairedDevice(deps.userDataDir, origin, deps.cipher),
        readDeviceConsent(deps.userDataDir, origin),
      ]);
      if (selection !== generation) return;
      loading = false;
      if (consent.get(origin)?.consent !== "declined") consent.set(origin, choice);
      if (device) {
        paired.set(origin, { deviceId: device.deviceId, userId: device.userId });
        untied.set(origin, device.token);
        start(origin, device.token);
        void tieToSignIn(origin);
      } else {
        paired.delete(origin);
        void pair();
      }
    },
    /** Pairs the current server when it is not paired yet, e.g. once the person signs in. */
    pair,
    async localMcpServers(origin: string) {
      return (client?.origin === origin && (await client.localMcp?.servers())) || [];
    },
    async removeLocalMcpServer(origin: string, id: string) {
      if (client?.origin === origin) await client.localMcp?.remove(id);
    },
    state(origin: string): Omit<RakazoDesktopDevice, "name"> | null {
      if (origin !== current) return null;
      return { deviceId: paired.get(origin)?.deviceId ?? null, allowed: isAllowed(origin) };
    },
    /**
     * Turning it on asks with the native prompt and keeps the answer only once this computer is
     * paired; turning it off stops every running and waiting request.
     */
    async setAllowed(origin: string, allowed: boolean) {
      if (origin !== current) return;
      if (!allowed) {
        const saving = decide(origin, "declined");
        if (client?.origin === origin) client.cancelAll();
        await saving;
        return;
      }
      if (loading) return;
      const seen = changes.get(origin);
      if (!isAllowed(origin) && !(await ask(origin))) return;
      if (current !== origin || changes.get(origin) !== seen) return;
      unavailable.delete(origin);
      pairingRetryAfter.delete(origin);
      await pairOnce(origin);
      if (!paired.has(origin)) throw new Error("Could not pair this computer");
      if (current !== origin || changes.get(origin) !== seen) return;
      await decide(origin, "allowed");
      if (current === origin && isAllowed(origin) && deps.prepareAccess)
        void bestEffort(
          "prepare computer app control",
          deps.prepareAccess(() => isActive() && current === origin && isAllowed(origin)),
        );
    },
    close() {
      const origins = new Set([...pairings.keys(), ...consentSaves.keys(), ...removals.keys()]);
      for (const origin of origins) {
        const file = deviceFile(deps.userDataDir, origin);
        const writes = [
          closingWrites.get(file),
          pairings.get(origin),
          consentSaves.get(origin),
          removals.get(origin),
        ];
        const closing = Promise.allSettled(writes).then(() => {
          if (closingWrites.get(file) === closing) closingWrites.delete(file);
        });
        closingWrites.set(file, closing);
      }
      ++generation;
      current = null;
      disconnect();
    },
  };
}

export type UserDeviceAccess = ReturnType<typeof createUserDeviceAccess>;
