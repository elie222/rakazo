import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HostComputerRequest } from "@rakazo/adapters/user-device-client";
import { MAX_RETRY_AFTER_MS } from "@rakazo/core";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverHeadersFor } from "../setup/setup-config.js";
import * as setupStore from "../setup/setup-store.js";
import type { DeviceTokenCipher } from "./user-device.js";
import {
  createUserDeviceAccess,
  deletePairedDevice,
  readDeviceConsent,
  readPairedDevice,
  saveDeviceConsent,
  savePairedDevice,
} from "./user-device.js";

vi.mock("../setup/setup-store.js", async (actual) => {
  const store = await actual<typeof setupStore>();
  return { ...store, writePrivateFile: vi.fn(store.writePrivateFile) };
});

const origin = "https://rakazo.example.com";
const other = "https://other.example.com";

// Reversible stand-in for OS encryption that still keeps the plaintext off disk.
const cipher: DeviceTokenCipher = {
  available: async () => true,
  encrypt: async (value) => Buffer.from(value.split("").reverse().join("")),
  decrypt: async (value) => value.toString().split("").reverse().join(""),
};

let userData: string;
beforeEach(async () => {
  userData = await mkdtemp(path.join(tmpdir(), "rakazo-device-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(userData, { recursive: true, force: true, maxRetries: 5 });
});

describe("device token storage", () => {
  it("keeps one encrypted, owner-only token per server origin", async () => {
    await savePairedDevice(
      userData,
      origin,
      { token: "secret-token", deviceId: "d1", userId: "user-1" },
      cipher,
    );
    await savePairedDevice(
      userData,
      other,
      { token: "other-token", deviceId: null, userId: null },
      cipher,
    );
    expect(await readPairedDevice(userData, origin, cipher)).toEqual({
      token: "secret-token",
      deviceId: "d1",
      userId: "user-1",
    });
    expect((await readPairedDevice(userData, other, cipher))?.token).toBe("other-token");
    const dir = path.join(userData, "devices");
    for (const name of await readdir(dir)) {
      const file = path.join(dir, name);
      expect(await readFile(file, "utf8")).not.toContain("secret-token");
      if (process.platform !== "win32") expect((await stat(file)).mode & 0o077).toBe(0);
    }
    await deletePairedDevice(userData, origin);
    expect(await readPairedDevice(userData, origin, cipher)).toBeNull();
    expect((await readPairedDevice(userData, other, cipher))?.token).toBe("other-token");
  });

  it("refuses to store a token without secure storage and ignores undecryptable ones", async () => {
    const device = { token: "t", deviceId: null, userId: null };
    await expect(
      savePairedDevice(userData, origin, device, { ...cipher, available: async () => false }),
    ).rejects.toThrow();
    expect(await readPairedDevice(userData, origin, cipher)).toBeNull();
    await savePairedDevice(userData, origin, device, cipher);
    expect(
      await readPairedDevice(userData, origin, {
        ...cipher,
        decrypt: async () => {
          throw new Error("locked");
        },
      }),
    ).toBeNull();
  });

  it("keeps this computer's consent per server origin, with the account it was given for", async () => {
    expect(await readDeviceConsent(userData, origin)).toBeNull();
    await saveDeviceConsent(userData, origin, { consent: "allowed", userId: "user-1" });
    await saveDeviceConsent(userData, other, { consent: "declined", userId: null });
    expect(await readDeviceConsent(userData, origin)).toEqual({
      consent: "allowed",
      userId: "user-1",
    });
    expect(await readDeviceConsent(userData, other)).toEqual({ consent: "declined", userId: null });
  });

  it("asks again when a decline was saved before accounts were, since the server's sign-out wrote those too", async () => {
    await saveDeviceConsent(userData, origin, { consent: "declined", userId: null });
    await saveDeviceConsent(userData, other, { consent: "allowed", userId: null });
    const dir = path.join(userData, "devices");
    for (const name of await readdir(dir)) {
      const file = path.join(dir, name);
      const { userId: _, ...legacy } = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify(legacy));
    }
    expect(await readDeviceConsent(userData, origin)).toBeNull();
    expect(await readDeviceConsent(userData, other)).toEqual({ consent: "allowed", userId: null });
  });
});

describe("remote computer access", () => {
  const accesses: ReturnType<typeof createUserDeviceAccess>[] = [];
  // select() pairs in the background; its token write must land before the directory is removed.
  afterEach(async () => {
    await Promise.all(accesses.splice(0).map((access) => access.pair()));
  });

  function setup(overrides: Partial<Parameters<typeof createUserDeviceAccess>[0]> = {}) {
    const requests: { url: string; init: RequestInit }[] = [];
    const clients: {
      origin: string;
      token: string;
      closed: boolean;
      cancelled: number;
      revoke: (reason?: "session-ended") => void;
      headers?: Record<string, string>;
      authorize: (request?: HostComputerRequest) => Promise<boolean>;
    }[] = [];
    const access = createUserDeviceAccess({
      userDataDir: userData,
      cipher,
      serverHeaders: () => ({}),
      device: async () => ({ name: "Test Mac", platform: "darwin" }),
      confirm: async () => true,
      fetch: async (url, init) => {
        requests.push({ url, init });
        if (url.endsWith("/api/devices/pair"))
          return Response.json({ deviceId: "device-1", token: "device-token" });
        return new Response(null, { status: 204 });
      },
      connect: (serverOrigin, token, events) => {
        const client = {
          origin: serverOrigin,
          token,
          closed: false,
          cancelled: 0,
          revoke: events.onRevoked,
          headers: events.serverHeaders?.(origin),
          authorize: (
            request: HostComputerRequest = { method: "environment", botId: "fixture-bot" },
          ) => events.authorize(request),
        };
        clients.push(client);
        return {
          close: () => {
            client.closed = true;
          },
          cancelAll: () => {
            client.cancelled += 1;
          },
        };
      },
      ...overrides,
    });
    accesses.push(access);
    return { access, requests, clients };
  }

  it("does not pair or grant computer access to a cleartext remote server", async () => {
    const fetch = vi.fn();
    const confirm = vi.fn(async () => true);
    const { access, clients } = setup({ fetch, confirm });
    const remote = "http://192.168.1.20:3100";
    await access.select(remote);
    await access.pair();
    await access.setAllowed(remote, true);
    expect(access.state(remote)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(clients).toHaveLength(0);
  });

  it.each(["allow", "deny", "caller left", "local access revoked"] as const)(
    "keeps the device observation decision in native main: %s",
    async (choice) => {
      const confirmed = deferred<boolean>();
      const confirmObservation = vi.fn(() => confirmed.promise);
      const fetch = vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith("/pair"))
          return Response.json({
            deviceId: "d1",
            token: "fixture-device",
            userId: "fixture-owner",
          });
        return Response.json(
          { allowed: init.method === "PUT", configured: init.method === "PUT" },
          { headers: { etag: '"initial"' } },
        );
      });
      const { access } = setup({ confirmObservation, fetch });
      await access.select(origin);
      await access.pair();
      let active = true;
      expect(await access.actionGrant("screenObserve", origin, true, () => active)).toBeNull();
      expect(confirmObservation).not.toHaveBeenCalled();
      await access.setAllowed(origin, true);
      expect(await access.actionGrant("screenObserve", origin, undefined, () => active)).toBe(
        "unconfigured",
      );
      const granting = access.actionGrant("screenObserve", origin, true, () => active);
      await vi.waitFor(() => expect(confirmObservation).toHaveBeenCalledWith(new URL(origin).host));
      if (choice === "caller left") active = false;
      if (choice === "local access revoked") await access.setAllowed(origin, false);
      confirmed.resolve(choice !== "deny");
      expect(await granting).toBe(choice === "allow");
      const puts = fetch.mock.calls.filter(([, init]) => init.method === "PUT");
      if (choice === "allow") {
        expect(puts).toHaveLength(1);
        expect(puts[0]![1]).toMatchObject({
          credentials: "include",
          redirect: "error",
          headers: { authorization: "Bearer fixture-device", "if-match": '"initial"' },
        });
      } else {
        expect(puts).toHaveLength(0);
      }
    },
  );

  it("pairs with the window session on its own and connects without granting anything", async () => {
    const confirm = vi.fn(async () => true);
    const { access, requests, clients } = setup({ confirm });
    await access.select(origin);
    await access.pair();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(`${origin}/api/devices/pair`);
    expect(requests[0]!.init).toMatchObject({ method: "POST", credentials: "include" });
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
      name: "Test Mac",
      platform: "darwin",
      pairingKey: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(clients).toMatchObject([{ origin, token: "device-token", closed: false }]);
    expect(access.state(origin)).toEqual({ deviceId: "device-1", allowed: false });
    expect(access.state(other)).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    expect(await readPairedDevice(userData, origin, cipher)).toEqual({
      token: "device-token",
      deviceId: "device-1",
      userId: null,
    });
  });

  it("preserves unconfigured observation and refuses a legacy Worker after enrollment, including after relaunch", async () => {
    const observation = {
      method: "screenObserve",
      botId: "fixture-bot",
      runId: "fixture-run",
      app: "Editor",
    } as const;
    const scoped = { ...observation, invocationId: "8db3ded0-d5a5-44da-a523-ff86ad489263" };
    let old = true;
    let consumed = false;
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/pair"))
        return Response.json({ deviceId: "d1", userId: "fixture-owner", token: "fixture-device" });
      if (url.endsWith("/self/session")) return new Response(null, { status: 204 });
      if (old) return new Response(null, { status: 404 });
      if (url.endsWith("/invocations/screen-observe")) {
        expect(JSON.parse(String(init.body))).toEqual(scoped);
        const status = consumed ? 403 : 204;
        consumed = true;
        return new Response(null, { status });
      }
      return Response.json(
        { configured: init.method === "PUT", allowed: init.method === "PUT" },
        { headers: { etag: '"initial"' } },
      );
    });
    const first = setup({ fetch, confirmObservation: async () => true });
    await first.access.select(origin);
    await first.access.pair();
    await first.access.setAllowed(origin, true);
    expect(await first.clients[0]!.authorize(observation)).toBe(true);
    old = false;
    expect(await first.clients[0]!.authorize(observation)).toBe(true);
    await first.access.actionGrant("screenObserve", origin, true, () => true);
    expect(await first.clients[0]!.authorize(observation)).toBe(false);
    expect(await first.clients[0]!.authorize(scoped)).toBe(true);
    expect(await first.clients[0]!.authorize(scoped)).toBe(false);
    first.access.close();
    old = true;
    const next = setup({ fetch });
    await next.access.select(origin);
    expect(await next.clients[0]!.authorize(observation)).toBe(false);
    expect(await next.clients[0]!.authorize(scoped)).toBe(false);
  });

  it("keeps app control consent and downgrade protection separate from observation", async () => {
    const common = { botId: "fixture-bot", runId: "fixture-run", app: "Editor" };
    const act: HostComputerRequest = {
      ...common,
      method: "screenAct",
      actions: [{ kind: "wait", ms: 0 }],
    };
    const scoped = { ...act, invocationId: "8db3ded0-d5a5-44da-a523-ff86ad489263" };
    let old = false;
    let consumed = false;
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/pair"))
        return Response.json({ deviceId: "d1", userId: "fixture-owner", token: "fixture-device" });
      if (url.endsWith("/self/session")) return new Response(null, { status: 204 });
      if (old) return new Response(null, { status: 404 });
      if (url.endsWith("/invocations/screen-act")) {
        expect(JSON.parse(String(init.body))).toEqual(scoped);
        const status = consumed ? 403 : 204;
        consumed = true;
        return new Response(null, { status });
      }
      return Response.json(
        { allowed: init.method === "PUT", configured: init.method === "PUT" },
        { headers: { etag: '"initial"' } },
      );
    });
    const confirmObservation = vi.fn(async () => true);
    const confirmAppControl = vi.fn(async () => false);
    const first = setup({ fetch, confirmObservation, confirmAppControl });
    await first.access.select(origin);
    await first.access.pair();
    await first.access.setAllowed(origin, true);
    expect(await first.access.actionGrant("screenObserve", origin, true, () => true)).toBe(true);
    expect(first.clients[0]!.headers?.["x-rakazo-desktop-invocations"]).toBe(
      "screen-observe,screen-act,execute",
    );
    expect(await first.access.actionGrant("screenAct", origin, true, () => true)).toBe(false);
    expect(confirmAppControl).toHaveBeenCalledWith(new URL(origin).host);
    expect(
      fetch.mock.calls.filter(
        ([url, init]) => url.endsWith("/grants/screen-act") && init.method === "PUT",
      ),
    ).toHaveLength(0);
    expect(await first.clients[0]!.authorize(act)).toBe(true);
    confirmAppControl.mockResolvedValue(true);
    expect(await first.access.actionGrant("screenAct", origin, true, () => true)).toBe(true);
    expect(await first.clients[0]!.authorize(act)).toBe(false);
    expect(await first.clients[0]!.authorize(scoped)).toBe(true);
    expect(await first.clients[0]!.authorize(scoped)).toBe(false);
    first.access.close();
    old = true;
    const next = setup({ fetch });
    await next.access.select(origin);
    expect(await next.clients[0]!.authorize(act)).toBe(false);
    expect(await next.clients[0]!.authorize(scoped)).toBe(false);
  });

  it("recovers the verified write mode from a withdrawn server grant after restoring a pairing", async () => {
    const token = "fixture-device";
    await savePairedDevice(
      userData,
      origin,
      { deviceId: "d1", userId: "fixture-owner", token },
      cipher,
    );
    await saveDeviceConsent(userData, origin, { consent: "allowed", userId: "fixture-owner" });
    let rolledBack = false;
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/self/session")) return new Response(null, { status: 204 });
      if (rolledBack) return new Response(null, { status: 404 });
      expect(url).toBe(`${origin}/api/devices/self/grants/screen-act`);
      return Response.json({ allowed: false, configured: true });
    });
    const { access, clients } = setup({ fetch });
    await access.select(origin);
    const unmarked: HostComputerRequest = {
      method: "screenAct",
      botId: "fixture-bot",
      runId: "fixture-run",
      app: "Editor",
      actions: [{ kind: "wait", ms: 0 }],
    };
    expect(await clients[0]!.authorize(unmarked)).toBe(false);
    rolledBack = true;
    expect(await clients[0]!.authorize(unmarked)).toBe(false);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/grants/screen-act"))).toHaveLength(1);
  });

  it("uses an independent shell prompt, and switching the device requires receipts for both write methods", async () => {
    const command = {
      argv: ["fixture-shell", "-lc", "echo fixture"],
      cwd: "/fixture",
      timeoutMs: 1000,
    };
    const legacy: HostComputerRequest = {
      method: "execute",
      botId: "fixture-bot",
      runId: "fixture-run",
      command,
    };
    const delivery = {
      ...legacy,
      invocationId: "8db3ded0-d5a5-44da-a523-ff86ad489263",
      approvedShell: { command: "echo fixture", timeoutMs: 1000 },
    };
    const act: HostComputerRequest = {
      method: "screenAct",
      botId: "fixture-bot",
      runId: "fixture-run",
      app: "Editor",
      actions: [{ kind: "wait", ms: 0 }],
    };
    let allowed = false;
    let consumed = false;
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/pair"))
        return Response.json({ deviceId: "d1", userId: "fixture-owner", token: "fixture-device" });
      if (url.endsWith("/invocations/shell")) {
        expect(JSON.parse(String(init.body))).toEqual(delivery);
        const ok = allowed && !consumed;
        if (ok) consumed = true;
        return new Response(null, { status: ok ? 204 : 403 });
      }
      expect(url).toBe(`${origin}/api/devices/self/grants/shell`);
      if (init.method === "PUT") allowed = true;
      if (init.method === "DELETE") allowed = false;
      return Response.json({ configured: allowed, allowed }, { headers: { etag: '"initial"' } });
    });
    const confirmShell = vi.fn(async () => false);
    const confirmAppControl = vi.fn(async () => true);
    const { access, clients } = setup({ fetch, confirmShell, confirmAppControl });
    await access.select(origin);
    await access.pair();
    await access.setAllowed(origin, true);
    expect(await clients[0]!.authorize(legacy)).toBe(true);
    expect(await clients[0]!.authorize(delivery)).toBe(false);
    expect(await access.actionGrant("execute", origin, true, () => true)).toBe(false);
    confirmShell.mockResolvedValue(true);
    expect(await access.actionGrant("execute", origin, true, () => true)).toBe(true);
    expect(confirmAppControl).not.toHaveBeenCalled();
    expect(await clients[0]!.authorize(legacy)).toBe(false);
    expect(await clients[0]!.authorize(act)).toBe(false);
    expect(await clients[0]!.authorize(delivery)).toBe(true);
    expect(await clients[0]!.authorize(delivery)).toBe(false);
    expect(await access.actionGrant("execute", origin, false, () => true)).toBe(false);
    expect(await clients[0]!.authorize(legacy)).toBe(false);
  });

  it.each([true, false])(
    "checks an older app-control API before the first shell frame on a restored pairing (configured=%s)",
    async (configured) => {
      await savePairedDevice(
        userData,
        origin,
        { deviceId: "d1", userId: "fixture-owner", token: "fixture-device" },
        cipher,
      );
      await saveDeviceConsent(userData, origin, { consent: "allowed", userId: "fixture-owner" });
      const fetch = vi.fn(async (url: string) => {
        if (url.endsWith("/self/session")) return new Response(null, { status: 204 });
        if (url.endsWith("/grants/shell")) return new Response(null, { status: 404 });
        expect(url).toBe(`${origin}/api/devices/self/grants/screen-act`);
        return Response.json({ allowed: false, configured });
      });
      const { access, clients } = setup({ fetch });
      await access.select(origin);
      expect(
        await clients[0]!.authorize({
          method: "execute",
          botId: "fixture-bot",
          command: { argv: ["fixture"] },
        }),
      ).toBe(!configured);
    },
  );

  it.each([409, 412, "lost"] as const)(
    "reconciles a first shell opt-in after %s without enrolling an unchanged device",
    async (failure) => {
      let old = false;
      const fetch = vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith("/pair"))
          return Response.json({
            deviceId: "d1",
            userId: "fixture-owner",
            token: "fixture-device",
          });
        if (url.endsWith("/self/session")) return new Response(null, { status: 204 });
        if (old) return new Response(null, { status: 404 });
        if (init.method === "PUT") {
          if (failure === "lost") throw new Error("Connection lost");
          return new Response(null, { status: failure });
        }
        return Response.json(
          { allowed: false, configured: false },
          { headers: { etag: '"initial"' } },
        );
      });
      const { access, clients } = setup({ fetch, confirmShell: async () => true });
      await access.select(origin);
      await access.pair();
      await access.setAllowed(origin, true);
      await expect(access.actionGrant("execute", origin, true, () => true)).rejects.toThrow();
      const request: HostComputerRequest = {
        method: "execute",
        botId: "fixture-bot",
        command: { argv: ["fixture"] },
      };
      old = true;
      expect(await clients[0]!.authorize(request)).toBe(failure !== "lost");
      old = false;
      expect(await clients[0]!.authorize(request)).toBe(true);
      old = true;
      expect(await clients[0]!.authorize(request)).toBe(true);
    },
  );

  it("keeps a first withdrawal retryable when its legacy action is still pending", async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/pair"))
        return Response.json({ deviceId: "device", userId: "owner", token: "credential" });
      if (init.method === "DELETE") return new Response(null, { status: 409 });
      return Response.json({ allowed: false, configured: false });
    });
    const { access, clients } = setup({ fetch });
    await access.select(origin);
    await access.pair();
    await access.setAllowed(origin, true);
    const frame: HostComputerRequest = {
      method: "execute",
      botId: "bot",
      command: { argv: ["fixture"] },
    };
    await expect(access.actionGrant("execute", origin, false, () => true)).rejects.toThrow();
    expect(await clients[0]!.authorize(frame)).toBe(true);
  });

  it("keeps an unresolved withdrawal closed if its follow-up read conflicts, then accepts an authoritative unconfigured read", async () => {
    let status = 409;
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/pair"))
        return Response.json({ deviceId: "device", userId: "owner", token: "credential" });
      if (init.method === "DELETE" || status !== 200)
        return new Response(null, { status: init.method === "DELETE" ? 409 : status });
      return Response.json({ allowed: false, configured: false });
    });
    const { access, clients } = setup({ fetch });
    await access.select(origin);
    await access.pair();
    await access.setAllowed(origin, true);
    const frame: HostComputerRequest = {
      method: "execute",
      botId: "bot",
      command: { argv: ["fixture"] },
    };
    await expect(access.actionGrant("execute", origin, false, () => true)).rejects.toThrow();
    expect(await clients[0]!.authorize(frame)).toBe(false);
    status = 404;
    expect(await clients[0]!.authorize(frame)).toBe(false);
    status = 200;
    expect(await clients[0]!.authorize(frame)).toBe(true);
  });

  it("withdraws an enrolled shell immediately without interrupting independently approved app control", async () => {
    const verifying = deferred<void>(),
      receiving = deferred<Response>(),
      withdrawing = deferred<void>(),
      deleting = deferred<Response>();
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/pair"))
        return Response.json({ deviceId: "device", userId: "owner", token: "credential" });
      if (init.method === "DELETE") {
        withdrawing.resolve();
        return deleting.promise;
      }
      if (url.endsWith("/invocations/shell")) {
        verifying.resolve();
        return receiving.promise;
      }
      if (url.endsWith("/invocations/screen-act")) return new Response(null, { status: 204 });
      return Response.json({ allowed: true, configured: true });
    });
    const { access, clients } = setup({ fetch });
    await access.select(origin);
    await access.pair();
    await access.setAllowed(origin, true);
    expect(await access.actionGrant("execute", origin, undefined, () => true)).toBe(true);
    const shell: HostComputerRequest = {
      method: "execute",
      botId: "bot",
      runId: "run",
      invocationId: "8db3ded0-d5a5-44da-a523-ff86ad489263",
      approvedShell: { command: "echo fixture", timeoutMs: 1000 },
      command: { argv: ["fixture"] },
    };
    const inFlight = clients[0]!.authorize(shell);
    await verifying.promise;
    const revoke = access.actionGrant("execute", origin, false, () => true);
    await withdrawing.promise;
    expect(await clients[0]!.authorize(shell)).toBe(false);
    expect(
      await clients[0]!.authorize({
        method: "screenAct",
        botId: "bot",
        runId: "run",
        invocationId: "c67bd66a-3ec1-42fd-80b6-4e2101b5d4c7",
        app: "Editor",
        actions: [{ kind: "wait", ms: 0 }],
      }),
    ).toBe(true);
    deleting.resolve(Response.json({ allowed: false, configured: true }));
    expect(await revoke).toBe(false);
    receiving.resolve(new Response(null, { status: 204 }));
    expect(await inFlight).toBe(false);
    expect(
      await clients[0]!.authorize({
        method: "execute",
        botId: "bot",
        command: { argv: ["fixture"] },
      }),
    ).toBe(false);
  });

  it("recovers a lost successful opt-in as permanently enrolled after restart", async () => {
    let committed = false;
    let old = false;
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/pair"))
        return Response.json({ deviceId: "d1", userId: "fixture-owner", token: "fixture-device" });
      if (url.endsWith("/self/session")) return new Response(null, { status: 204 });
      if (old) return new Response(null, { status: 404 });
      if (init.method === "PUT") {
        committed = true;
        throw new Error("Lost response");
      }
      return Response.json(
        { allowed: committed, configured: committed },
        { headers: { etag: '"initial"' } },
      );
    });
    const first = setup({ fetch, confirmShell: async () => true });
    await first.access.select(origin);
    await first.access.pair();
    await first.access.setAllowed(origin, true);
    await expect(first.access.actionGrant("execute", origin, true, () => true)).rejects.toThrow();
    first.access.close();
    const next = setup({ fetch });
    await next.access.select(origin);
    const request: HostComputerRequest = {
      method: "execute",
      botId: "fixture-bot",
      command: { argv: ["fixture"] },
    };
    old = true;
    expect(await next.clients[0]!.authorize(request)).toBe(false);
    old = false;
    expect(await next.clients[0]!.authorize(request)).toBe(false);
    old = true;
    expect(await next.clients[0]!.authorize(request)).toBe(false);
  });

  it("uses the selected server's proxy authentication for native device pairing", async () => {
    const headers = { "X-Access-Token": "test-only" };
    const { access, requests } = setup({
      serverHeaders: (url) =>
        serverHeadersFor(url, { mode: "existing", serverUrl: origin, headers }),
    });
    await access.select(origin);
    await access.pair();
    await access.select(other);
    await access.pair();
    expect(
      requests
        .filter(({ url }) => url.endsWith("/pair"))
        .map(({ init }) => new Headers(init.headers).get("x-access-token")),
    ).toEqual(["test-only", null]);
  });

  it.each(["settings", "request"] as const)(
    "saves consent before permission setup from %s, so a restart keeps it",
    async (source) => {
      const prepareAccess = vi.fn(async () => {
        expect(await readDeviceConsent(userData, origin)).toMatchObject({ consent: "allowed" });
        expect(access.state(origin)?.allowed).toBe(true);
      });
      const { access, clients } = setup({ prepareAccess });
      await access.select(origin);
      await access.pair();
      if (source === "settings") await access.setAllowed(origin, true);
      else expect(await clients[0]!.authorize()).toBe(true);
      expect(prepareAccess).toHaveBeenCalledOnce();
      await prepareAccess.mock.results[0]!.value;
    },
  );

  it.each(["settings", "request"] as const)(
    "does not offer setup or authorize access when saving consent from %s fails",
    async (source) => {
      const prepareAccess = vi.fn(async () => undefined);
      const { access, clients } = setup({ prepareAccess });
      await access.select(origin);
      await access.pair();
      const failure = Object.assign(new Error("Permission denied"), { code: "EACCES" });
      vi.mocked(setupStore.writePrivateFile).mockRejectedValueOnce(failure);
      const request =
        source === "settings" ? access.setAllowed(origin, true) : clients[0]!.authorize();
      await expect(request).rejects.toBe(failure);
      expect(prepareAccess).not.toHaveBeenCalled();
      expect(access.state(origin)?.allowed).toBe(false);
      expect(await readDeviceConsent(userData, origin)).toBeNull();
    },
  );

  it("refuses requests sharing an approval when its consent write fails", async () => {
    const answer = deferred<boolean>();
    const written = deferred<void>();
    const confirm = vi.fn(() => answer.promise);
    const prepareAccess = vi.fn(async () => undefined);
    const { access, clients } = setup({ confirm, prepareAccess });
    await access.select(origin);
    await access.pair();
    vi.mocked(setupStore.writePrivateFile)
      .mockClear()
      .mockImplementationOnce(() => written.promise);
    const first = clients[0]!.authorize();
    const second = clients[0]!.authorize();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    answer.resolve(true);
    await vi.waitFor(() => expect(setupStore.writePrivateFile).toHaveBeenCalledOnce());
    const failure = Object.assign(new Error("Permission denied"), { code: "EACCES" });
    const refused = expect(first).rejects.toBe(failure);
    written.reject(failure);
    await refused;
    expect(await second).toBe(false);
    expect(prepareAccess).not.toHaveBeenCalled();
    expect(access.state(origin)?.allowed).toBe(false);
  });

  it.each(["disable", "revoke"] as const)(
    "does not start setup after %s while saving allowed consent",
    async (action) => {
      const saved = deferred<void>();
      const prepareAccess = vi.fn(async () => undefined);
      const { access, clients } = setup({ prepareAccess });
      await access.select(origin);
      await access.pair();
      vi.mocked(setupStore.writePrivateFile)
        .mockClear()
        .mockImplementationOnce(() => saved.promise);
      const turningOn = access.setAllowed(origin, true);
      await vi.waitFor(() => expect(setupStore.writePrivateFile).toHaveBeenCalledOnce());
      const turningOff =
        action === "disable" ? access.setAllowed(origin, false) : clients[0]!.revoke();
      saved.resolve();
      await turningOn;
      await turningOff;
      expect(prepareAccess).not.toHaveBeenCalled();
      expect(access.state(origin)?.allowed).toBe(false);
      await vi.waitFor(async () =>
        expect(await readDeviceConsent(userData, origin)).toMatchObject({ consent: "declined" }),
      );
    },
  );

  it("runs commands while setup is open, and invalidates setup when access is revoked", async () => {
    const ready = deferred<void>();
    const prepareAccess = vi.fn((_valid: () => boolean) => ready.promise);
    const { access, clients } = setup({ prepareAccess });
    await access.select(origin);
    await access.pair();
    expect(await clients[0]!.authorize()).toBe(true);
    expect(prepareAccess).toHaveBeenCalledOnce();
    const valid = prepareAccess.mock.calls[0]![0];
    expect(valid()).toBe(true);
    await access.setAllowed(origin, false);
    expect(valid()).toBe(false);
    ready.resolve();
    await prepareAccess.mock.results[0]!.value;
    expect(await clients[0]!.authorize()).toBe(false);
  });

  it("asks once on the first request, keeps the answer, and lets waiting requests share it", async () => {
    const answer = deferred<boolean>();
    const confirm = vi.fn(() => answer.promise);
    const { access, clients } = setup({ confirm });
    await access.select(origin);
    await access.pair();
    const first = clients[0]!.authorize();
    const second = clients[0]!.authorize();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledWith("rakazo.example.com");
    answer.resolve(true);
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(await clients[0]!.authorize()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(access.state(origin)?.allowed).toBe(true);
    expect(await readDeviceConsent(userData, origin)).toMatchObject({ consent: "allowed" });

    const relaunched = setup({ confirm });
    await relaunched.access.select(origin);
    expect(await relaunched.clients[0]!.authorize()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("refuses every request after Cancel without asking again, until turned back on", async () => {
    const confirm = vi.fn(async () => false);
    const { access, clients } = setup({ confirm });
    await access.select(origin);
    await access.pair();
    expect(await clients[0]!.authorize()).toBe(false);
    expect(await clients[0]!.authorize()).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await readDeviceConsent(userData, origin)).toMatchObject({ consent: "declined" });

    confirm.mockResolvedValue(true);
    await access.setAllowed(origin, true);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(await clients[0]!.authorize()).toBe(true);
    await access.setAllowed(origin, false);
    expect(await clients[0]!.authorize()).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(access.state(origin)).toEqual({ deviceId: "device-1", allowed: false });
  });

  it("stops running and waiting work, but keeps the connection, when turned off", async () => {
    await saveDeviceConsent(userData, origin, { consent: "allowed", userId: null });
    const { access, clients } = setup();
    await access.select(origin);
    await access.pair();
    await access.setAllowed(origin, false);
    expect(clients).toMatchObject([{ closed: false, cancelled: 1 }]);
    expect(await clients[0]!.authorize()).toBe(false);
  });

  it("refuses new commands immediately while saving a disabled choice", async () => {
    const { access, clients } = setup();
    await access.select(origin);
    await access.pair();
    await access.setAllowed(origin, true);
    const saved = deferred<void>();
    vi.mocked(setupStore.writePrivateFile)
      .mockClear()
      .mockImplementationOnce(() => saved.promise);
    const turningOff = access.setAllowed(origin, false);
    await vi.waitFor(() => expect(setupStore.writePrivateFile).toHaveBeenCalledOnce());
    expect(await clients[0]!.authorize()).toBe(false);
    saved.resolve();
    await turningOff;
  });

  it("stops work and stays off when saving the choice fails", async () => {
    await saveDeviceConsent(userData, origin, { consent: "allowed", userId: null });
    const { access, clients } = setup();
    await access.select(origin);
    await access.pair();
    const failure = Object.assign(new Error("Permission denied"), { code: "EACCES" });
    vi.mocked(setupStore.writePrivateFile).mockRejectedValueOnce(failure);
    await expect(access.setAllowed(origin, false)).rejects.toBe(failure);
    expect(clients).toMatchObject([{ cancelled: 1 }]);
    expect(await clients[0]!.authorize()).toBe(false);
    expect(await readDeviceConsent(userData, origin)).toBeNull();

    await access.select(other);
    await access.select(origin);
    expect(await clients.at(-1)!.authorize()).toBe(false);
    expect(access.state(origin)?.allowed).toBe(false);
  });

  it("ignores a prompt answered after access was turned off or revoked", async () => {
    let answer!: Deferred<boolean>;
    const confirm = vi.fn(() => {
      answer = deferred<boolean>();
      return answer.promise;
    });
    const { access, clients, requests } = setup({ confirm });
    await access.select(origin);
    await access.pair();
    const waiting = clients[0]!.authorize();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await access.setAllowed(origin, false);
    answer.resolve(true);
    expect(await waiting).toBe(false);
    expect(await readDeviceConsent(userData, origin)).toMatchObject({ consent: "declined" });

    const turningOn = access.setAllowed(origin, true);
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    clients[0]!.revoke();
    answer.resolve(true);
    await turningOn;
    expect(await readDeviceConsent(userData, origin)).toBeNull();
    expect(access.state(origin)).toEqual({ deviceId: null, allowed: false });
    expect(requests.filter(({ url }) => url.endsWith("/pair"))).toHaveLength(1);
  });

  it("fails turning on and stays off when pairing fails", async () => {
    await saveDeviceConsent(userData, origin, { consent: "declined", userId: null });
    let status = 409;
    const fetch = vi.fn(async () =>
      status === 200
        ? Response.json({ deviceId: "device-1", token: "device-token" })
        : new Response(null, { status }),
    );
    const { access, clients } = setup({ fetch });
    await access.select(origin);
    await expect(access.setAllowed(origin, true)).rejects.toThrow();
    expect(access.state(origin)).toEqual({ deviceId: null, allowed: false });
    expect(await readDeviceConsent(userData, origin)).toBeNull();
    status = 200;
    await access.setAllowed(origin, true);
    expect(access.state(origin)).toEqual({ deviceId: "device-1", allowed: true });
    expect(clients).toHaveLength(1);
  });

  it("keeps access off when it is turned off while pairing", async () => {
    await saveDeviceConsent(userData, origin, { consent: "declined", userId: null });
    let respond: () => void = () => undefined;
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          respond = () => resolve(Response.json({ deviceId: "device-1", token: "device-token" }));
        }),
    );
    const { access } = setup({ fetch, confirm: async () => true });
    await access.select(origin);
    const turningOn = access.setAllowed(origin, true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    await access.setAllowed(origin, false);
    respond();
    await turningOn;
    expect(await readDeviceConsent(userData, origin)).toMatchObject({ consent: "declined" });
    expect(access.state(origin)?.allowed).toBe(false);
  });

  it("ignores a page asking for a server it no longer shows", async () => {
    const confirm = vi.fn(async () => true);
    let respond = () => {};
    const started = deferred();
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          respond = () => resolve(Response.json({ deviceId: "device-1", token: "device-token" }));
          started.resolve();
        }),
    );
    const { access, clients } = setup({ confirm, fetch });
    await access.select(origin);
    const pairing = access.pair();
    await started.promise;
    try {
      await access.setAllowed(other, true);
      expect(confirm).not.toHaveBeenCalled();
      expect(await readDeviceConsent(userData, other)).toBeNull();
    } finally {
      respond();
      await pairing;
    }
    expect(clients).toHaveLength(1);
    expect(await readPairedDevice(userData, origin, cipher)).toEqual({
      token: "device-token",
      deviceId: "device-1",
      userId: null,
    });
  });

  it("retries a signed-out pairing on the next page load but not a refused one", async () => {
    let status = 401;
    const fetch = vi.fn(async (url: string) =>
      url.endsWith("/api/devices/pair") && status === 200
        ? Response.json({ deviceId: "device-1", token: "device-token" })
        : new Response(null, { status }),
    );
    const { access, clients } = setup({ fetch });
    await access.select(origin);
    await access.pair();
    expect(clients).toEqual([]);
    status = 200;
    await access.pair();
    expect(clients).toHaveLength(1);

    vi.useFakeTimers({ toFake: ["Date"] });
    const refused = setup({ fetch });
    for (const refusal of [400, 403, 404, 405, 409, 413, 415, 422, 426]) {
      status = refusal;
      const target = `https://refused-${refusal}.example.com`;
      await refused.access.select(target);
      await refused.access.pair();
      // Past any retry delay, so only a remembered refusal keeps the second load from asking.
      vi.setSystemTime(Date.now() + MAX_RETRY_AFTER_MS + 1);
      await refused.access.pair();
      expect(fetch.mock.calls.filter(([url]) => url.startsWith(target))).toHaveLength(1);
    }
  });

  it("retries a pairing the server could not answer on a later page load", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const failure of [503, 502, 500, 429, 408, "network"] as const) {
      let failing = true;
      const fetch = vi.fn(async (url: string) => {
        if (!url.endsWith("/api/devices/pair")) return new Response(null, { status: 204 });
        if (failing && failure === "network") throw new Error("offline");
        return failing
          ? new Response(null, { status: failure as number })
          : Response.json({ deviceId: "device-1", token: "device-token" });
      });
      const { access, clients } = setup({ fetch });
      await access.select(`https://retry-${failure}.example.com`);
      await access.pair();
      await access.pair();
      expect(clients).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(1);
      failing = false;
      vi.advanceTimersByTime(5_000);
      await access.pair();
      expect(clients).toHaveLength(1);
    }
  });

  it("reuses a random request key after a lost pairing response", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const tokens: string[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/api/devices/pair")) return new Response(null, { status: 204 });
      const { pairingKey } = JSON.parse(init!.body as string);
      tokens.push(pairingKey);
      if (tokens.length < 3) throw new Error("response lost");
      return Response.json({ deviceId: "device-1", token: "server-token" });
    });
    const { access, clients } = setup({ fetch });
    await access.select(other);
    await access.pair();
    vi.advanceTimersByTime(5_000);
    await access.pair();
    vi.advanceTimersByTime(5_000);
    await access.pair();
    expect(tokens.length).toBeGreaterThanOrEqual(3);
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(clients).toHaveLength(1);
  });

  it("starts a fresh pairing after the server refuses recovery by another sign-in", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const keys: string[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/api/devices/pair")) return new Response(null, { status: 204 });
      keys.push(JSON.parse(init!.body as string).pairingKey);
      if (keys.length === 1) throw new Error("response lost");
      if (keys.length === 2) return new Response(null, { status: 401 });
      return Response.json({ deviceId: "device-1", token: "server-token" });
    });
    const { access, clients } = setup({ fetch });
    await access.select(other);
    await access.pair();
    vi.advanceTimersByTime(5_000);
    await access.pair();
    await access.pair();
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(clients).toHaveLength(1);
  });

  it.each([429, 503])("honors Retry-After after %i without scheduling requests", async (status) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetch = vi.fn(async () =>
      fetch.mock.calls.length === 1
        ? new Response(null, { status, headers: { "retry-after": "60" } })
        : Response.json({ deviceId: "device-1", token: "server-token" }),
    );
    const { access, clients } = setup({ fetch });
    await access.select(other);
    await access.pair();
    await access.pair();
    vi.advanceTimersByTime(59_999);
    await access.pair();
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await access.pair();
    expect(clients).toHaveLength(1);
  });

  it("sends a fresh request when computer access is turned on during the retry delay", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetch = vi.fn(async () =>
      fetch.mock.calls.length === 1
        ? new Response(null, { status: 503, headers: { "retry-after": "60" } })
        : Response.json({ deviceId: "device-1", token: "server-token" }),
    );
    const { access, clients } = setup({ fetch });
    await access.select(other);
    await access.pair();
    expect(fetch).toHaveBeenCalledTimes(1);
    await access.setAllowed(other, true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(clients).toHaveLength(1);
  });

  it("never pairs without secure storage", async () => {
    const { access, requests } = setup({ cipher: { ...cipher, available: async () => false } });
    await access.select(origin);
    await access.pair();
    expect(requests).toEqual([]);
  });

  it("reconnects on launch, disconnects when switching servers, and stops on close", async () => {
    await savePairedDevice(
      userData,
      origin,
      { token: "saved-token", deviceId: "d1", userId: null },
      cipher,
    );
    await saveDeviceConsent(userData, other, { consent: "declined", userId: null });
    const { access, clients, requests } = setup();
    await access.select(origin);
    expect(clients).toMatchObject([{ origin, token: "saved-token", closed: false }]);
    await access.select(other);
    await access.pair();
    expect(clients[0]!.closed).toBe(true);
    expect(clients).toHaveLength(1);
    expect(requests.map((request) => request.url)).toEqual([`${origin}/api/devices/self/session`]);
    await access.select(origin);
    expect(clients).toHaveLength(2);
    access.close();
    expect(clients[1]!.closed).toBe(true);
  });

  it("ties a saved pairing to the sign-in once, retrying until the server ties it", async () => {
    await savePairedDevice(
      userData,
      origin,
      { token: "saved-token", deviceId: "d1", userId: null },
      cipher,
    );
    const statuses = [401, 403, 500];
    const release = deferred();
    const { access, requests } = setup({
      fetch: async (url, init) => {
        requests.push({ url, init });
        // The first request is still out when the window signs in.
        if (requests.length === 1) await release.promise;
        return new Response(null, { status: statuses.shift() ?? 204 });
      },
    });
    await access.select(origin);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      url: `${origin}/api/devices/self/session`,
      init: {
        method: "POST",
        credentials: "include",
        headers: { authorization: "Bearer saved-token" },
      },
    });
    await access.pair();
    release.resolve();
    await vi.waitFor(() => expect(requests).toHaveLength(2));

    await access.pair();
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    await access.pair();
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    // The fake fetch does no I/O, so every pending promise settles before setImmediate runs.
    await new Promise(setImmediate);
    await access.pair();
    await new Promise(setImmediate);
    expect(requests).toHaveLength(4);
  });

  it("forgets a revoked token and stays unpaired until turned back on", async () => {
    await savePairedDevice(
      userData,
      origin,
      { token: "saved-token", deviceId: "d1", userId: null },
      cipher,
    );
    await saveDeviceConsent(userData, origin, { consent: "allowed", userId: null });
    const confirm = vi.fn(async () => true);
    const { access, clients, requests } = setup({ confirm });
    await access.select(origin);
    clients[0]!.revoke();
    await vi.waitFor(async () =>
      expect(await readPairedDevice(userData, origin, cipher)).toBeNull(),
    );
    await vi.waitFor(async () =>
      expect(await readDeviceConsent(userData, origin)).toMatchObject({ consent: "declined" }),
    );
    expect(access.state(origin)).toEqual({ deviceId: null, allowed: false });
    await access.pair();
    expect(requests.map((request) => request.url)).toEqual([`${origin}/api/devices/self/session`]);

    await access.setAllowed(origin, true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(access.state(origin)).toEqual({ deviceId: "device-1", allowed: true });
    expect(clients.at(-1)).toMatchObject({ token: "device-token", closed: false });
  });
  it.each(["credential", "grant marker"])(
    "finishes revoked %s cleanup before re-pairing, including after relaunch",
    async (blocked) => {
      await savePairedDevice(
        userData,
        origin,
        { token: "old-device-token", deviceId: "old-device", userId: "fixture-owner" },
        cipher,
      );
      await saveDeviceConsent(userData, origin, { consent: "allowed", userId: "fixture-owner" });
      const fetch = vi.fn(async (url: string) => {
        if (url.endsWith("/self/session")) return new Response(null, { status: 204 });
        if (url.endsWith("/grants/screen-act"))
          return Response.json({ configured: true, allowed: true });
        expect(url).toBe(`${origin}/api/devices/pair`);
        return Response.json({
          token: "new-device-token",
          deviceId: "new-device",
          userId: "fixture-owner",
        });
      });
      const first = setup({ fetch });
      await first.access.select(origin);
      expect(await first.access.actionGrant("screenAct", origin, undefined, () => true)).toBe(true);
      const dir = path.join(userData, "devices");
      const files = await readdir(dir);
      const name = files.find((name) =>
        blocked === "credential"
          ? /^[a-f0-9]{32}\.json$/.test(name)
          : name.endsWith(".writes-v1.json"),
      );
      expect(name).toBeDefined();
      const obstacle = path.join(dir, name!);
      await rm(obstacle);
      await mkdir(obstacle);
      await writeFile(path.join(obstacle, "hold"), "fixture");
      first.clients[0]!.revoke("session-ended");
      await first.access.pair();
      expect(first.access.state(origin)?.deviceId).toBeNull();
      expect(fetch.mock.calls.some(([url]) => url.endsWith("/pair"))).toBe(false);
      const journal = (await readdir(dir)).find((name) => name.endsWith(".removing.json"));
      expect(await readFile(path.join(dir, journal!), "utf8")).toMatch(/^[a-f0-9]{64}$/);
      first.access.close();
      const next = setup({ fetch });
      await next.access.select(origin);
      expect(next.clients).toHaveLength(0);
      await next.access.pair();
      expect(fetch.mock.calls.some(([url]) => url.endsWith("/pair"))).toBe(false);
      await rm(path.join(obstacle, "hold"));
      await rmdir(obstacle);
      await next.access.pair();
      expect(next.clients).toMatchObject([{ token: "new-device-token" }]);
      expect(await readPairedDevice(userData, origin, cipher)).toMatchObject({
        deviceId: "new-device",
      });
      const remaining = await readdir(dir);
      expect(remaining).not.toContain(journal);
      expect(remaining.some((name) => name.includes(".writes-v1."))).toBe(false);
    },
  );

  it("cannot recreate a revoked pairing's grant marker from a late grant response", async () => {
    const delayed = deferred<Response>();
    const writing = deferred<void>();
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/pair"))
        return Response.json({
          token: "fixture-token",
          userId: "owner",
          deviceId: "fixture-device",
        });
      if (init.method === "PUT") {
        writing.resolve();
        return delayed.promise;
      }
      return Response.json(
        { allowed: false, configured: false },
        { headers: { etag: '"initial"' } },
      );
    });
    const { access, clients } = setup({ fetch, confirmShell: async () => true });
    await access.select(origin);
    await access.pair();
    await access.setAllowed(origin, true);
    const grant = access.actionGrant("execute", origin, true, () => true);
    await writing.promise;
    clients[0]!.revoke();
    await vi.waitFor(async () =>
      expect(await readPairedDevice(userData, origin, cipher)).toBeNull(),
    );
    delayed.resolve(new Response(null, { status: 204 }));
    await expect(grant).rejects.toThrow("Pairing no longer active");
    await vi.waitFor(async () => {
      expect(
        (await readdir(path.join(userData, "devices"))).filter(
          (name) => name.includes("writes-v1") || name.includes(".removing"),
        ),
      ).toEqual([]);
    });
  });

  /** A server that pairs whoever the window is signed in as. */
  function accountServer() {
    const server = { account: null as string | null, paired: 0 };
    const fetch = vi.fn(async (url: string) => {
      if (!url.endsWith("/api/devices/pair")) return new Response(null, { status: 204 });
      if (server.account === null) return new Response(null, { status: 401 });
      server.paired += 1;
      return Response.json({
        deviceId: `device-${server.paired}`,
        token: `token-${server.paired}`,
        userId: server.account,
      });
    });
    return { server, fetch };
  }

  it("keeps access for an account that signs out and back in, without asking again", async () => {
    const { server, fetch } = accountServer();
    const confirm = vi.fn(async () => true);
    const { access, clients } = setup({ fetch, confirm });
    server.account = "alice";
    await access.select(origin);
    await access.pair();
    expect(await clients[0]!.authorize()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);

    server.account = null;
    clients[0]!.revoke("session-ended");
    await vi.waitFor(async () =>
      expect(await readPairedDevice(userData, origin, cipher)).toBeNull(),
    );
    expect(access.state(origin)).toEqual({ deviceId: null, allowed: false });
    await access.pair();
    expect(clients).toHaveLength(1);

    server.account = "alice";
    await access.pair();
    expect(clients.at(-1)).toMatchObject({ token: "token-2", closed: false });
    expect(access.state(origin)).toEqual({ deviceId: "device-2", allowed: true });
    expect(await clients.at(-1)!.authorize()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await readDeviceConsent(userData, origin)).toEqual({
      consent: "allowed",
      userId: "alice",
    });
  });

  it("never hands one account's access to the next person who signs in", async () => {
    const { server, fetch } = accountServer();
    const confirm = vi.fn(async () => true);
    const { access, clients } = setup({ fetch, confirm });
    server.account = "alice";
    await access.select(origin);
    await access.setAllowed(origin, true);
    expect(access.state(origin)).toEqual({ deviceId: "device-1", allowed: true });

    server.account = null;
    clients[0]!.revoke("session-ended");
    server.account = "bob";
    await access.pair();
    expect(clients.at(-1)).toMatchObject({ token: "token-2", closed: false });
    expect(access.state(origin)).toEqual({ deviceId: "device-2", allowed: false });

    confirm.mockResolvedValueOnce(false);
    expect(await clients.at(-1)!.authorize()).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("ignores a prompt from a sign-in that ended before it was answered", async () => {
    const { server, fetch } = accountServer();
    let answer!: Deferred<boolean>;
    const confirm = vi.fn(() => {
      answer = deferred<boolean>();
      return answer.promise;
    });
    const { access, clients } = setup({ fetch, confirm });
    server.account = "alice";
    await access.select(origin);
    await access.pair();
    const waiting = clients[0]!.authorize();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));

    server.account = null;
    clients[0]!.revoke("session-ended");
    server.account = "bob";
    await access.pair();
    answer.resolve(true);
    expect(await waiting).toBe(false);
    expect(access.state(origin)).toEqual({ deviceId: "device-2", allowed: false });
    expect(await readDeviceConsent(userData, origin)).toBeNull();
  });

  it("pairs the next account even when its page loaded before the old pairing ended", async () => {
    const { server, fetch } = accountServer();
    const { access, clients } = setup({ fetch });
    server.account = "alice";
    await access.select(origin);
    await access.pair();

    server.account = "bob";
    await access.pair();
    expect(clients).toHaveLength(1);
    clients[0]!.revoke("session-ended");
    await vi.waitFor(() => expect(clients).toHaveLength(2));
    expect(clients[1]).toMatchObject({ token: "token-2", closed: false });
    expect(access.state(origin)).toEqual({ deviceId: "device-2", allowed: false });
  });

  it("does not let a saved answer for another account through after a relaunch", async () => {
    await savePairedDevice(
      userData,
      origin,
      { token: "saved-token", deviceId: "d1", userId: "bob" },
      cipher,
    );
    await saveDeviceConsent(userData, origin, { consent: "allowed", userId: "alice" });
    const confirm = vi.fn(async () => false);
    const { access, clients } = setup({ confirm });
    await access.select(origin);
    expect(access.state(origin)).toEqual({ deviceId: "d1", allowed: false });
    expect(await clients[0]!.authorize()).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});
