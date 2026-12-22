import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BrowserEgressConsentProof } from "@rakazo/contracts";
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
  remoteComputerRoot,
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
      authorize: (lifecycle?: boolean) => Promise<boolean>;
      browserEgress: Parameters<
        Parameters<typeof createUserDeviceAccess>[0]["connect"]
      >[2]["browserEgress"];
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
        if (url.includes("/api/devices/browser-egress/bots/") && init?.method !== "POST")
          return Response.json({ name: "Test bot", revision: null });
        return new Response(null, { status: 204 });
      },
      connect: (serverOrigin, token, events) => {
        const client = {
          origin: serverOrigin,
          token,
          closed: false,
          cancelled: 0,
          revoke: events.onRevoked,
          authorize: events.authorize,
          browserEgress: events.browserEgress,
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

  it.each([true, false])(
    "records consent %s across a focus change without admitting work",
    async (answer) => {
      let active = true;
      const confirm = vi.fn(async () => {
        active = false;
        return answer;
      });
      const { access, clients } = setup({ isActive: () => active, confirm });
      await access.select(origin);
      await access.pair();
      const client = clients[0]!;
      expect(await client.authorize()).toBe(false);
      expect(await readDeviceConsent(userData, origin)).toMatchObject({
        consent: answer ? "allowed" : "declined",
      });
      active = true;
      expect(await client.authorize()).toBe(answer);
      expect(confirm).toHaveBeenCalledOnce();
    },
  );

  it("separates remote workspaces even for servers on different ports of one host", () => {
    expect(remoteComputerRoot(userData, origin)).not.toBe(
      remoteComputerRoot(userData, `${origin}:8443`),
    );
  });

  it("keeps accepted work connected while another window is active and still honors revocation", async () => {
    let active = true;
    const { access, clients } = setup({ isActive: () => active });
    await access.select(origin);
    await access.pair();
    const client = clients[0]!;
    expect(await client.authorize()).toBe(true);
    active = false;
    expect(await client.authorize()).toBe(false);
    expect(await client.authorize(true)).toBe(true);
    expect(client.closed).toBe(false);
    expect(client.cancelled).toBe(0);
    active = true;
    expect(await client.authorize()).toBe(true);
    await access.setAllowed(origin, false);
    expect(client.cancelled).toBe(1);
    expect(await client.authorize()).toBe(false);
    expect(await client.authorize(true)).toBe(false);
  });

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

  it("does not prompt another server when focus changes during browser verification", async () => {
    let active = true;
    const confirmBrowserEgress = vi.fn(async () => true);
    const { access } = setup({
      isActive: () => active,
      confirmBrowserEgress,
      fetch: async (url) => {
        if (url.endsWith("/api/devices/pair"))
          return Response.json({ deviceId: "device-1", token: "device-token" });
        active = false;
        return Response.json({ name: "Test bot", revision: null });
      },
    });
    await access.select(origin);
    await access.pair();
    await expect(
      access.setBrowserEgress(origin, "bot-example", ["www.example.com"]),
    ).resolves.toBeNull();
    expect(confirmBrowserEgress).not.toHaveBeenCalled();
  });

  it("offers local tool servers to the paired account until access is turned off", async () => {
    let active = true;
    let localMcp: Parameters<
      Parameters<typeof createUserDeviceAccess>[0]["connect"]
    >[2]["localMcp"];
    const chooseConfig = vi.fn(async () => null);
    const { access } = setup({
      isActive: () => active,
      localMcpPrompts: () => ({ chooseConfig, approve: async () => "stop" }),
      fetch: async () =>
        Response.json({ deviceId: "device-1", token: "device-token", userId: "user-1" }),
      connect: (_origin, _token, events) => {
        localMcp = events.localMcp;
        return { close: () => undefined, cancelAll: () => undefined };
      },
    });
    await access.select(origin);
    await access.pair();
    // Its own prompt approves each server, so command access is not needed first.
    expect(access.state(origin)).toMatchObject({ allowed: false });
    expect(localMcp!.authorize()).toBe(true);
    await localMcp!.handle(
      { spaceId: "space-1", threadId: "thread-1", botId: "bot-1" },
      { kind: "import" },
      { signal: new AbortController().signal },
    );
    expect(chooseConfig).toHaveBeenCalledOnce();
    expect(await access.localMcpServers(origin)).toEqual([]);
    active = false;
    expect(localMcp!.authorize()).toBe(false);
    active = true;
    await access.setAllowed(origin, false);
    expect(localMcp!.authorize()).toBe(false);
  });

  it("requires native approval per bot and revokes its live browser connections", async () => {
    await savePairedDevice(
      userData,
      origin,
      {
        token: "device-token",
        deviceId: "device-example",
        userId: "user-example",
      },
      cipher,
    );
    const confirmBrowserEgress = vi.fn(async () => false);
    const answer = deferred<boolean>();
    const { access, clients, requests } = setup({
      confirm: () => answer.promise,
      confirmBrowserEgress,
    });
    await access.select(origin);
    const approval = clients[0]!.browserEgress!;
    const activation = () =>
      requests.find(
        ({ url, init }) =>
          url.endsWith("/api/devices/browser-egress/bots/bot-example") && init?.method === "POST",
      );
    const hosts = ["www.example.com"];
    const unconfirmed = { expectedRevision: null, nonce: "4e951aa7-1a45-4389-acf7-979ff67be227" };
    expect(await approval("bot-example", hosts, unconfirmed)).toBeUndefined();
    expect(await access.setBrowserEgress(origin, "bot-example", hosts)).toBeNull();
    expect(await approval("bot-example", hosts, unconfirmed)).toBeUndefined();
    expect(activation()).toBeUndefined();

    confirmBrowserEgress.mockResolvedValue(true);
    expect(await access.setBrowserEgress(origin, "bot-example", hosts)).toBe("device-example");
    expect(confirmBrowserEgress).toHaveBeenCalledWith(new URL(origin).host, "Test bot", hosts);
    expect(activation()?.init).toMatchObject({
      headers: { authorization: "Bearer device-token" },
    });
    const body = JSON.parse(String(activation()?.init.body));
    expect(body).toMatchObject({ hosts, expectedRevision: null });
    const proof = BrowserEgressConsentProof.parse(body);
    const active = await approval("bot-example", hosts, proof);
    expect(active?.hosts).toEqual(new Set(hosts));
    const revoked = { ...proof, expectedRevision: "24686078-c41e-4994-bdaa-5dd3721869bd" };
    expect(await approval("bot-example", hosts, revoked)).toBeUndefined();
    expect(await approval("another-bot", hosts, proof)).toBeUndefined();
    confirmBrowserEgress.mockResolvedValueOnce(false);
    const reading = approval("bot-example", hosts, proof);
    expect(await access.setBrowserEgress(origin, "another-bot", hosts)).toBeNull();
    expect(await reading).toBeDefined();
    await access.setAllowed(origin, false);
    expect(await approval("bot-example", hosts, proof)).toBeUndefined();
    const reenabling = access.setAllowed(origin, true);
    expect(await approval("bot-example", hosts, proof)).toBeUndefined();
    expect(await clients[0]!.authorize()).toBe(false);
    answer.resolve(false);
    await reenabling;
    expect(await approval("bot-example", hosts, proof)).toBeUndefined();
    expect(await readDeviceConsent(userData, origin)).toMatchObject({ consent: "declined" });
    await expect(access.setBrowserEgress(origin, "bot-example", hosts)).rejects.toThrow(
      "Allow bot access in Computers settings first.",
    );
    expect(active?.signal.aborted).toBe(true);
    expect(await approval("bot-example", hosts, proof)).toBeUndefined();
  });

  it("does not activate a browser approval if the desktop disconnects during the local save", async () => {
    await savePairedDevice(
      userData,
      origin,
      { token: "device-token", deviceId: "device-example", userId: "user-example" },
      cipher,
    );
    const { access, requests } = setup({ confirmBrowserEgress: async () => true });
    await access.select(origin);
    const writing = deferred<string>();
    const finishWrite = deferred();
    const { writePrivateFile } =
      await vi.importActual<typeof setupStore>("../setup/setup-store.js");
    vi.mocked(setupStore.writePrivateFile).mockImplementationOnce(async (file, content) => {
      await writePrivateFile(file, content);
      writing.resolve(file);
      await finishWrite.promise;
    });
    const save = access.setBrowserEgress(origin, "bot-example", ["www.example.com"]);
    const proofFile = await writing.promise;
    access.close();
    finishWrite.resolve();
    await expect(save).rejects.toThrow("Browser routing changed. Try again.");
    await expect(stat(proofFile)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      requests.some(
        ({ url, init }) => url.includes("/browser-egress/bots/") && init.method === "POST",
      ),
    ).toBe(false);
  });

  it("does not send a superseded browser approval after its local write finishes", async () => {
    await savePairedDevice(
      userData,
      origin,
      { token: "device-token", deviceId: "device-example", userId: "user-example" },
      cipher,
    );
    const { access, requests } = setup({ confirmBrowserEgress: async () => true });
    await access.select(origin);
    const writing = deferred();
    const finishWrite = deferred();
    vi.mocked(setupStore.writePrivateFile).mockImplementationOnce(async () => {
      writing.resolve();
      await finishWrite.promise;
    });
    const oldSave = access.setBrowserEgress(origin, "bot-example", ["www.example.com"]);
    await writing.promise;
    const newHosts = ["other.example.com"];
    const newSave = access.setBrowserEgress(origin, "bot-example", newHosts);
    finishWrite.resolve();

    await expect(oldSave).rejects.toThrow("Browser routing changed. Try again.");
    expect(await newSave).toBe("device-example");
    const postedHosts = requests
      .filter(({ url, init }) => url.includes("/browser-egress/bots/") && init.method === "POST")
      .map(({ init }) => JSON.parse(String(init.body)).hosts);
    expect(postedHosts).toEqual([newHosts]);
  });

  it("withdraws the in-flight browser approval when computer access is disabled", async () => {
    await savePairedDevice(
      userData,
      origin,
      { token: "device-token", deviceId: "device-example", userId: "user-example" },
      cipher,
    );
    const posted = deferred<{ signal: AbortSignal; proof: BrowserEgressConsentProof }>();
    const finish = deferred();
    const withdrawn = vi.fn();
    const { access, clients } = setup({
      confirmBrowserEgress: async () => true,
      fetch: async (url, init) => {
        if (!url.includes("/browser-egress/bots/")) return new Response(null, { status: 204 });
        if (init.method === "POST") {
          posted.resolve({
            signal: init.signal!,
            proof: BrowserEgressConsentProof.parse(JSON.parse(String(init.body))),
          });
          await finish.promise;
          return new Response(null, { status: 204 });
        }
        if (init.method === "DELETE") {
          withdrawn(JSON.parse(String(init.body)));
          return new Response(null, { status: 204 });
        }
        return Response.json({ name: "Test bot", revision: null });
      },
    });
    await access.select(origin);
    const hosts = ["www.example.com"];
    const save = access.setBrowserEgress(origin, "bot-example", hosts);
    const { signal, proof } = await posted.promise;
    expect(await clients[0]!.browserEgress!("bot-example", hosts, proof)).toBeDefined();
    await access.setAllowed(origin, false);
    expect(signal.aborted).toBe(true);
    finish.resolve();

    await expect(save).rejects.toThrow("Browser routing changed. Try again.");
    expect(withdrawn).toHaveBeenCalledExactlyOnceWith(proof);
    expect(await clients[0]!.browserEgress!("bot-example", hosts, proof)).toBeUndefined();
  });

  it("keeps the prior browser approval and live connections when activation fails", async () => {
    await savePairedDevice(
      userData,
      origin,
      { token: "device-token", deviceId: "device-example", userId: "user-example" },
      cipher,
    );
    let status = 204;
    let proof: BrowserEgressConsentProof | undefined;
    let rejectedProof: BrowserEgressConsentProof | undefined;
    const { access, clients } = setup({
      confirmBrowserEgress: async () => true,
      fetch: async (url, init) => {
        if (!url.includes("/browser-egress/bots/")) return new Response(null, { status: 204 });
        if (init.method === "POST") {
          const sent = BrowserEgressConsentProof.parse(JSON.parse(String(init.body)));
          if (status === 204) proof = sent;
          else rejectedProof = sent;
          return new Response(null, { status });
        }
        return Response.json({ name: "Test bot", revision: null });
      },
    });
    await access.select(origin);
    const approval = clients[0]!.browserEgress!;
    const hosts = ["www.example.com"];
    await access.setBrowserEgress(origin, "bot-example", hosts);
    const active = await approval("bot-example", hosts, proof!);
    expect(active?.hosts).toEqual(new Set(hosts));
    status = 409;
    const rejectedHosts = ["other.example.com"];
    await expect(access.setBrowserEgress(origin, "bot-example", rejectedHosts)).rejects.toThrow(
      "Browser routing changed",
    );
    expect(rejectedProof).toBeDefined();
    expect(await approval("bot-example", rejectedHosts, rejectedProof!)).toBeUndefined();
    expect(active?.signal.aborted).toBe(false);
    expect((await approval("bot-example", hosts, proof!))?.hosts).toEqual(new Set(hosts));
  });

  it("closes an approved browser connection when the general computer prompt is declined", async () => {
    await savePairedDevice(
      userData,
      origin,
      { token: "device-token", deviceId: "device-example", userId: "user-example" },
      cipher,
    );
    const { access, clients, requests } = setup({
      confirm: async () => false,
      confirmBrowserEgress: async () => true,
    });
    await access.select(origin);
    const hosts = ["www.example.com"];
    await access.setBrowserEgress(origin, "bot-example", hosts);
    const saved = requests.find(
      ({ url, init }) => url.includes("/browser-egress/bots/") && init.method === "POST",
    );
    const proof = BrowserEgressConsentProof.parse(JSON.parse(String(saved?.init.body)));
    const desktop = clients[0]!;
    const active = await desktop.browserEgress!("bot-example", hosts, proof);
    expect(active?.signal.aborted).toBe(false);

    expect(await desktop.authorize()).toBe(false);
    expect(active?.signal.aborted).toBe(true);
    expect(await desktop.browserEgress!("bot-example", hosts, proof)).toBeUndefined();
  });

  it("keeps new browser connections open when a successful save retires the prior proof", async () => {
    await savePairedDevice(
      userData,
      origin,
      { token: "device-token", deviceId: "device-example", userId: "user-example" },
      cipher,
    );
    let revision: string | null = null;
    const activated = deferred<BrowserEgressConsentProof>();
    const finish = deferred();
    let priorProof: BrowserEgressConsentProof | undefined;
    const { access, clients } = setup({
      confirmBrowserEgress: async () => true,
      fetch: async (url, init) => {
        if (!url.includes("/browser-egress/bots/")) return new Response(null, { status: 204 });
        if (init.method !== "POST") return Response.json({ name: "Test bot", revision });
        const proof = BrowserEgressConsentProof.parse(JSON.parse(String(init.body)));
        revision = proof.nonce;
        if (priorProof) {
          activated.resolve(proof);
          await finish.promise;
        } else {
          priorProof = proof;
        }
        return new Response(null, { status: 204 });
      },
    });
    await access.select(origin);
    const approval = clients[0]!.browserEgress!;
    const priorHosts = ["www.example.com"];
    await access.setBrowserEgress(origin, "bot-example", priorHosts);
    const prior = await approval("bot-example", priorHosts, priorProof!);
    const newHosts = ["other.example.com"];
    const save = access.setBrowserEgress(origin, "bot-example", newHosts);
    const newProof = await activated.promise;
    const current = await approval("bot-example", newHosts, newProof);
    finish.resolve();

    expect(await save).toBe("device-example");
    expect(prior?.signal.aborted).toBe(true);
    expect(current?.signal.aborted).toBe(false);
    expect(await approval("bot-example", priorHosts, priorProof!)).toBeUndefined();
  });

  it.each(["user-example", null])(
    "recovers an activated site list after a lost response with cached user ID %s",
    async (userId) => {
      const deviceId = "device-example";
      await savePairedDevice(userData, origin, { token: "device-token", deviceId, userId }, cipher);
      const hosts = ["www.example.com"];
      let proof: BrowserEgressConsentProof | undefined;
      const requests: string[] = [];
      const { access } = setup({
        confirmBrowserEgress: async () => true,
        fetch: async (url, init) => {
          if (!url.includes("/browser-egress/bots/")) return new Response(null, { status: 204 });
          if (init.method === "POST") {
            requests.push(String(init.body));
            if (requests.length === 1) {
              proof = BrowserEgressConsentProof.parse(JSON.parse(String(init.body)));
              throw new Error("The response was lost");
            }
            return new Response(null, { status: 204 });
          }
          return Response.json({ name: "Test bot", revision: null });
        },
      });
      await access.select(origin);
      expect(await access.setBrowserEgress(origin, "bot-example", hosts)).toBe(deviceId);
      expect(requests).toEqual([requests[0], requests[0]]);
      access.close();

      const restarted = setup();
      await restarted.access.select(origin);
      const approval = restarted.clients[0]!.browserEgress!;
      expect((await approval("bot-example", hosts, proof!))?.hosts).toEqual(new Set(hosts));
      expect(await approval("bot-example", ["other.example.com"], proof!)).toBeUndefined();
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
    expect(await readDeviceConsent(userData, origin)).toMatchObject({ consent: "declined" });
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
    expect(await readDeviceConsent(userData, origin)).toMatchObject({ consent: "declined" });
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

  it("waits for revocation before a reopened window reads the previous allowance", async () => {
    const first = setup();
    await first.access.select(origin);
    await first.access.pair();
    await first.access.setAllowed(origin, true);
    const writing = deferred();
    const finish = deferred();
    const { writePrivateFile } =
      await vi.importActual<typeof setupStore>("../setup/setup-store.js");
    vi.mocked(setupStore.writePrivateFile).mockImplementationOnce(async (file, contents) => {
      writing.resolve();
      await finish.promise;
      await writePrivateFile(file, contents);
    });
    const revoking = first.access.setAllowed(origin, false);
    await writing.promise;
    first.access.close();
    const next = setup();
    const reopening = next.access.select(origin);
    finish.resolve();
    await Promise.all([revoking, reopening]);
    expect(next.access.state(origin)?.allowed).toBe(false);
    expect(await next.clients[0]!.authorize()).toBe(false);
  });

  it("reuses an unfinished pairing after the server window closes and reopens", async () => {
    const started = deferred();
    const response = deferred<Response>();
    const first = setup({
      fetch: async () => {
        started.resolve();
        return response.promise;
      },
    });
    await first.access.select(origin);
    await started.promise;
    first.access.close();
    const next = setup();
    const reopening = next.access.select(origin);
    await next.access.pair();
    response.resolve(Response.json({ deviceId: "first-device", token: "first-token" }));
    await reopening;
    await next.access.pair();
    expect(first.clients).toHaveLength(0);
    expect(next.clients).toMatchObject([{ origin, token: "first-token" }]);
    expect(next.requests.some(({ url }) => url.endsWith("/api/devices/pair"))).toBe(false);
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
