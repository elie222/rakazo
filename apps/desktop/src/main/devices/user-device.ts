import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import type {
  HostComputerRequest,
  UserDeviceClientOptions,
} from "@rakazo/adapters/user-device-client";
import type {
  RakazoDesktopDevice,
  UserDevicePairRequest,
  UserDevicePairResponse,
} from "@rakazo/contracts";
import {
  DESKTOP_INVOCATIONS_HEADER,
  desktopActionPaths,
  USER_DEVICE_PAIR_PATH,
  USER_DEVICE_PATH,
  USER_DEVICE_SESSION_PATH,
} from "@rakazo/contracts";
import { secureHttpOrigin } from "@rakazo/contracts/network-host";
import { isRetryableError, parseRetryAfter } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { readPrivateFile, writePrivateFile } from "../setup/setup-store.js";

export interface DeviceTokenCipher {
  available(): Promise<boolean>;
  encrypt(value: string): Promise<Buffer>;
  decrypt(value: Buffer): Promise<string>;
}

const MAX_DEVICE_FILE_BYTES = 8 * 1024;
const MAX_TOKEN_LENGTH = 1024;

function grantConfigured(state: unknown) {
  return state &&
    typeof state === "object" &&
    "configured" in state &&
    typeof state.configured === "boolean"
    ? state.configured
    : undefined;
}

type SharedMethod = keyof typeof desktopActionPaths;
/** Selecting the verified write path is sticky for this pairing, including after withdrawal. */
const markerNames = {
  screenObserve: "observe-v1",
  screenAct: "writes-v1",
  execute: "writes-v1",
} satisfies Record<SharedMethod, string>;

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

function deviceFile(userDataDir: string, origin: string, suffix = "") {
  const key = createHash("sha256").update(origin).digest("hex").slice(0, 32);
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
  device: () => Promise<UserDevicePairRequest>;
  /** The native consent prompt. Resolves true only when the person clicks Allow. */
  confirm: (host: string) => Promise<boolean>;
  confirmObservation?: (host: string) => Promise<boolean>;
  confirmAppControl?: (host: string) => Promise<boolean>;
  confirmShell?: (host: string) => Promise<boolean>;
  /** Optional screen setup follows the persisted consent, including consent asked by a bot. */
  prepareAccess?: (valid: () => boolean) => Promise<void>;
  serverHeaders: (url: string) => Record<string, string>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  connect: (
    origin: string,
    token: string,
    events: Pick<UserDeviceClientOptions, "onRevoked" | "authorize" | "serverHeaders">,
  ) => { close(): void; cancelAll(): void };
}) {
  let current: string | null = null;
  let generation = 0;
  let client: { origin: string; close(): void; cancelAll(): void } | undefined;
  const paired = new Map<
    string,
    Omit<PairedDevice, "token"> & {
      withdrawals?: Partial<Record<SharedMethod, { pending: boolean }>>;
    }
  >();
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
  /** Complete a revoked pairing's cleanup before reusing its origin. */
  const revokedDigests = new Map<string, string>();
  const removals = new Map<string, Promise<boolean>>();
  const markerWrites = new Set<Promise<void>>();
  const changingWriteMode = new Map<string, Promise<void>>();
  function beginWriteModeChange(marker: string) {
    let finish!: () => void;
    changingWriteMode.set(
      marker,
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    return () => {
      changingWriteMode.delete(marker);
      finish();
    };
  }
  let writeModeGeneration = 0;

  function disconnect() {
    client?.close();
    client = undefined;
  }

  function credentialDigest(token: string) {
    return createHash("sha256").update(token).digest("hex");
  }

  function grantMarker(origin: string, digest: string, marker: string) {
    return deviceFile(deps.userDataDir, origin, `.${digest}.${marker}`);
  }

  async function cleanRevokedPairing(origin: string) {
    const pendingFile = deviceFile(deps.userDataDir, origin, ".removing");
    const stored = await readPrivateFile(pendingFile, 64);
    const digest = revokedDigests.get(origin) ?? stored;
    if (digest === null && !(await hasGrantMarker(pendingFile))) return true;
    if (!digest || !/^[0-9a-f]{64}$/.test(digest))
      throw new Error("Cannot read pending paired computer cleanup");
    revokedDigests.set(origin, digest);
    // The digest identifies only this credential's markers. Keep it until every deletion
    // succeeds so a restart can finish without reconnecting the revoked credential.
    if (digest !== stored) await writePrivateFile(pendingFile, digest);
    // Revocation already removed the pairing in memory. Drain writes that passed their
    // pairing check earlier so none can recreate a marker after its deletion.
    await Promise.allSettled(markerWrites);
    await deletePairedDevice(deps.userDataDir, origin);
    for (const name of new Set(Object.values(markerNames))) {
      const marker = grantMarker(origin, digest, name);
      await rm(marker, { force: true });
      await rm(`${marker}.pending`, { force: true });
    }
    await rm(pendingFile, { force: true });
    revokedDigests.delete(origin);
    return true;
  }

  function finishRevocation(origin: string): Promise<boolean> {
    const running = removals.get(origin);
    if (running) return running;
    const attempt = bestEffort("clean up revoked paired computer", cleanRevokedPairing(origin))
      .then((success) => success === true)
      .finally(() => removals.delete(origin));
    removals.set(origin, attempt);
    return attempt;
  }

  async function markGrant(file: string, stillPaired: boolean) {
    if (!stillPaired) throw new Error("Pairing no longer active");
    const writing = writeFile(file, "1", { mode: 0o600, flag: "wx" }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
    markerWrites.add(writing);
    try {
      await writing;
    } finally {
      markerWrites.delete(writing);
    }
  }

  async function hasGrantMarker(file: string) {
    try {
      await lstat(file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return false;
    }
  }

  function deviceRequest(
    origin: string,
    token: string,
    route: string,
    method: string,
    init?: { etag?: string; body?: string },
  ) {
    return deps.fetch(new URL(route, origin).href, {
      method,
      credentials: "include",
      headers: {
        ...deps.serverHeaders(origin),
        authorization: `Bearer ${token}`,
        ...(init?.etag ? { "if-match": init.etag } : {}),
        ...(init?.body ? { "content-type": "application/json" } : {}),
      },
      ...(init?.body ? { body: init.body } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  }

  /** Once this pairing selects a shared action, an older API or Worker cannot downgrade it. */
  async function authorizeAction(
    origin: string,
    token: string,
    request: Extract<HostComputerRequest, { method: SharedMethod }>,
  ) {
    const file = grantMarker(origin, credentialDigest(token), markerNames[request.method]);
    const device = paired.get(origin);
    if (!device) return false;
    const paths = desktopActionPaths[request.method];
    if (request.invocationId) {
      const withdrawal = device.withdrawals?.[request.method];
      if (
        withdrawal?.pending ||
        !request.runId ||
        (request.method === "execute" && !request.approvedShell)
      )
        return false;
      const response = await deviceRequest(origin, token, paths.delivery, "POST", {
        body: JSON.stringify(request),
      });
      await response.body?.cancel();
      if (response.status !== 204) return false;
      await markGrant(file, paired.get(origin) === device);
      return device.withdrawals?.[request.method] === withdrawal;
    }
    const selectedMode = writeModeGeneration;
    if ((await hasGrantMarker(file)) || changingWriteMode.has(file)) return false;
    const pending = `${file}.pending`;
    const recovering = request.method !== "screenObserve" && (await hasGrantMarker(pending));
    if (changingWriteMode.has(file)) return false;
    const finishRecovery = recovering ? beginWriteModeChange(file) : undefined;
    try {
      let response = await deviceRequest(origin, token, paths.grant, "GET");
      let currentEndpoint = true;
      // An act-only API can still know the pairing switched both write methods.
      if (request.method === "execute" && response.status === 404) {
        await response.body?.cancel();
        currentEndpoint = false;
        response = await deviceRequest(origin, token, desktopActionPaths.screenAct.grant, "GET");
      }
      if (response.ok) {
        const configured = grantConfigured(await response.json());
        if (configured === true) {
          await markGrant(file, paired.get(origin) === device);
          return false;
        }
        if (configured !== false || (recovering && !currentEndpoint)) return false;
        if (recovering) await rm(pending, { force: true });
      } else {
        await response.body?.cancel();
        if (response.status !== 404 || recovering) return false;
      }
      return (
        !(await hasGrantMarker(pending)) &&
        !(await hasGrantMarker(file)) &&
        (request.method === "screenObserve" || selectedMode === writeModeGeneration) &&
        (recovering || !changingWriteMode.has(file))
      );
    } finally {
      finishRecovery?.();
    }
  }

  function start(origin: string, token: string) {
    disconnect();
    const active = {
      origin,
      close: () => connection.close(),
      cancelAll: () => connection.cancelAll(),
    };
    const connection = deps.connect(origin, token, {
      serverHeaders: (url) => ({
        ...deps.serverHeaders(url),
        [DESKTOP_INVOCATIONS_HEADER]: "screen-observe,screen-act,execute",
      }),
      onRevoked: (reason) => {
        if (client !== active) return;
        client = undefined;
        paired.delete(origin);
        untied.delete(origin);
        revokedDigests.set(origin, credentialDigest(token));
        void finishRevocation(origin);
        // Signing out ends the pairing but keeps the answer for that account's next sign-in;
        // a prompt still open belongs to the ended sign-in. Removed or rejected otherwise:
        // stay unpaired until turned back on.
        if (reason !== "session-ended") {
          void bestEffort("save revoked paired computer consent", decide(origin, "declined"));
          return;
        }
        changes.set(origin, (changes.get(origin) ?? 0) + 1);
        // Whoever signed in next may have loaded the page before this arrived.
        if (current === origin) void pair();
      },
      authorize: async (request) => {
        if (!(await authorize(origin))) return false;
        if (
          request.method !== "screenObserve" &&
          request.method !== "screenAct" &&
          request.method !== "execute"
        )
          return true;
        return (
          client === active &&
          (await authorizeAction(origin, token, request)) &&
          client === active &&
          isAllowed(origin)
        );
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
    const saved = { consent: choice, userId: paired.get(origin)?.userId ?? null };
    consent.set(origin, saved);
    changes.set(origin, (changes.get(origin) ?? 0) + 1);
    const save = (consentSaves.get(origin) ?? Promise.resolve()).then(() =>
      saveDeviceConsent(deps.userDataDir, origin, saved).catch(async (error) => {
        if (choice === "allowed" && consent.get(origin) === saved) consent.delete(origin);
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
    if (isAllowed(origin)) return true;
    const seen = changes.get(origin);
    const answer = await ask(origin);
    // Turned off, revoked, or already answered while the prompt was open.
    if (changes.get(origin) !== seen) {
      await consentSaves.get(origin);
      return isAllowed(origin);
    }
    await decide(origin, answer ? "allowed" : "declined");
    if (answer && current === origin && isAllowed(origin) && deps.prepareAccess)
      void bestEffort(
        "prepare computer app control",
        deps.prepareAccess(() => current === origin && isAllowed(origin)),
      );
    return answer && current === origin && isAllowed(origin);
  }

  function pair() {
    const origin = current;
    if (origin === null) return Promise.resolve();
    void tieToSignIn(origin);
    if (consent.get(origin)?.consent === "declined") {
      return revokedDigests.has(origin)
        ? finishRevocation(origin).then(() => undefined)
        : Promise.resolve();
    }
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
    if (!(await finishRevocation(origin))) return;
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

  return {
    /** Switches to a server origin (or none), connecting or pairing unless this computer declined it. */
    async select(origin: string | null) {
      origin = secureHttpOrigin(origin ?? undefined);
      if (origin === current) return;
      const selection = ++generation;
      disconnect();
      current = origin;
      if (origin === null) return;
      const [clean, choice] = await Promise.all([
        finishRevocation(origin),
        readDeviceConsent(deps.userDataDir, origin),
      ]);
      if (selection !== generation) return;
      if (consent.get(origin)?.consent !== "declined") consent.set(origin, choice);
      if (!clean) return;
      const device = await readPairedDevice(deps.userDataDir, origin, deps.cipher);
      if (selection !== generation) return;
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
    state(origin: string): Omit<RakazoDesktopDevice, "name"> | null {
      if (origin !== current) return null;
      return { deviceId: paired.get(origin)?.deviceId ?? null, allowed: isAllowed(origin) };
    },
    async actionGrant(
      method: SharedMethod,
      origin: string,
      allowed: boolean | undefined,
      callerActive: () => boolean,
    ): Promise<boolean | "unconfigured" | null> {
      const device = paired.get(origin);
      const selected = generation;
      const consentChange = changes.get(origin);
      const valid = () =>
        callerActive() &&
        current === origin &&
        generation === selected &&
        paired.get(origin) === device &&
        changes.get(origin) === consentChange &&
        isAllowed(origin);
      if (!device?.deviceId || !valid()) return null;
      const saved = await readPairedDevice(deps.userDataDir, origin, deps.cipher);
      if (
        !saved ||
        saved.deviceId !== device.deviceId ||
        saved.userId !== device.userId ||
        !valid()
      )
        return null;
      const request = (verb: string, etag?: string) =>
        deviceRequest(origin, saved.token, desktopActionPaths[method].grant, verb, { etag });
      // Old servers do not advertise this control. The bearer and the precondition remain in main.
      const mark = (file: string) => markGrant(file, paired.get(origin) === device);
      const marker = grantMarker(origin, credentialDigest(saved.token), markerNames[method]);
      const changeWriteGrant = async (value: boolean, etag?: string) => {
        const withdrawal = { pending: true };
        if (!value) {
          device.withdrawals ??= {};
          device.withdrawals[method] = withdrawal;
        }
        try {
          // Withdrawals wait for an earlier transition instead of dropping the revocation.
          while (changingWriteMode.has(marker)) {
            if (value) return false;
            await changingWriteMode.get(marker);
          }
          if (!valid()) return false;
          const finish = beginWriteModeChange(marker);
          writeModeGeneration++;
          const pending = `${marker}.pending`;
          try {
            // Persist uncertainty before sending. A lost grant response must not allow a downgrade.
            await mark(pending);
            if (!valid()) return false;
            const changed = await request(value ? "PUT" : "DELETE", etag);
            await changed.body?.cancel();
            if (changed.ok) {
              await mark(marker);
              await rm(pending, { force: true });
            } else if (changed.status === 409 || changed.status === 412) {
              // A stale precondition can mean someone withdrew the grant. Confirm the persisted
              // mode before clearing uncertainty; a permanent marker is never removed here.
              const check = await request("GET");
              if (check.ok) {
                const configured = grantConfigured(await check.json());
                if (configured === true) await mark(marker);
                if (typeof configured === "boolean") await rm(pending, { force: true });
              } else {
                await check.body?.cancel();
              }
            }
            if (!changed.ok) throw new Error("Could not change device access");
            return valid() ? value : null;
          } finally {
            finish();
          }
        } finally {
          withdrawal.pending = false;
        }
      };
      if (allowed === false && method !== "screenObserve") return changeWriteGrant(false);
      if (allowed === false) await mark(marker);
      const response = await request(allowed === false ? "DELETE" : "GET");
      if (!response.ok) {
        await response.body?.cancel();
        if (allowed === undefined) return null;
        throw new Error("Could not change device access");
      }
      const state = await response.json();
      if (
        !state ||
        typeof state !== "object" ||
        !("allowed" in state) ||
        typeof state.allowed !== "boolean" ||
        !valid()
      )
        return null;
      if (allowed === undefined && "configured" in state && state.configured === false)
        return "unconfigured";
      if ("configured" in state && state.configured === true) await mark(marker);
      if (allowed !== true || state.allowed) return state.allowed;
      const etag = response.headers.get("etag");
      const confirm = {
        screenObserve: deps.confirmObservation,
        screenAct: deps.confirmAppControl,
        execute: deps.confirmShell,
      }[method];
      if (!etag || !(await confirm?.(new URL(origin).host)) || !valid()) return false;
      if (method === "screenObserve") {
        await mark(marker);
        if (!valid()) return false;
        const changed = await request("PUT", etag);
        await changed.body?.cancel();
        if (!changed.ok) throw new Error("Could not change device access");
        return valid() ? true : null;
      }
      return changeWriteGrant(true, etag);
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
      // A previously declined (or mistaken) answer must not block asking again.
      if (consent.get(origin)?.consent === "declined") {
        consent.delete(origin);
        await rm(deviceFile(deps.userDataDir, origin, ".consent"), { force: true }).catch(
          () => undefined,
        );
      }
      const seen = changes.get(origin);
      if (!isAllowed(origin) && !(await ask(origin))) return;
      if (changes.get(origin) !== seen && consent.get(origin)?.consent !== "allowed") return;
      unavailable.delete(origin);
      pairingRetryAfter.delete(origin);
      await pairOnce(origin);
      if (!paired.has(origin)) throw new Error("Could not pair this computer");
      if (changes.get(origin) !== seen) return;
      await decide(origin, "allowed");
      if (current === origin && isAllowed(origin) && deps.prepareAccess)
        void bestEffort(
          "prepare computer app control",
          deps.prepareAccess(() => current === origin && isAllowed(origin)),
        );
    },
    close() {
      ++generation;
      current = null;
      disconnect();
    },
  };
}

export type UserDeviceAccess = ReturnType<typeof createUserDeviceAccess>;
