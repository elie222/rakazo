import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostScreen } from "../screens/host-screen.js";
import { HOST_COMPUTER_DEVICE_ID, withHostComputerScreen } from "./host-computer-device.js";
import { startHostComputerServer } from "./host-computer-server.js";
import type { UserDeviceGateway } from "./user-device-protocol.js";

const token = "cd".repeat(32);
const grantedAt = new Date("2026-11-01T00:00:00Z");
const settingsTouchedAt = new Date("2026-12-01T00:00:00Z");

async function collect<T>(values: AsyncIterable<T>) {
  const out: T[] = [];
  for await (const value of values) out.push(value);
  return out;
}

describe("this computer's screen on the desktop app's own server", () => {
  let root: string;
  let server: Awaited<ReturnType<typeof startHostComputerServer>>;
  let computerHost: string | null;
  let hostEnabledAt: Date | null;
  const screen: HostScreen = {
    observe: vi.fn(async (_scope, app) => ({ app, tree: "[1] button Save" })),
    act: vi.fn(async () => ({ completed: 1 })),
    close: vi.fn(async () => undefined),
  };
  const prisma = {
    deploymentSettings: {
      findUnique: async () => ({
        computerHost,
        computerHostEnabledAt: hostEnabledAt,
        updatedAt: settingsTouchedAt,
      }),
    },
  } as unknown as PrismaClient;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "rakazo-host-device-"));
    server = await startHostComputerServer({ root, token, hostname: "127.0.0.1", screen });
    server.setEnabled(true);
    computerHost = "this-mac";
    hostEnabledAt = grantedAt;
  });
  afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  function gateway(devices?: UserDeviceGateway) {
    return withHostComputerScreen(devices, {
      prisma,
      sandboxKind: "docker",
      url: `http://127.0.0.1:${server.port}`,
      token,
    })!;
  }

  it("offers only the screen, and only while bots run on this computer", async () => {
    expect(await gateway().connected("user")).toEqual({
      deviceId: HOST_COMPUTER_DEVICE_ID,
      name: "This computer",
      platform: process.platform,
      screenOnly: true,
    });
    expect(await gateway().pairedSince("user")).toEqual(grantedAt);

    computerHost = "docker";
    expect(await gateway().connected("user")).toBeNull();
    expect(await gateway().pairedSince("user")).toBeNull();
  });

  it("never substitutes the local host for an explicit unavailable paired id", async () => {
    expect(await gateway().connected("user", "missing")).toBeNull();
    expect((await gateway().connected("user", HOST_COMPUTER_DEVICE_ID))?.deviceId).toBe(
      HOST_COMPUTER_DEVICE_ID,
    );
    expect(await gateway().list("user")).toEqual([
      expect.objectContaining({ deviceId: HOST_COMPUTER_DEVICE_ID, connected: true, bound: true }),
    ]);
  });

  it("is offline while the desktop app refuses access", async () => {
    server.setEnabled(false);
    expect(await gateway().connected("user")).toBeNull();
  });

  it("stays listed, offline, when it misses an answer while access is on", async () => {
    const devices = gateway();
    await devices.list("user");
    server.setEnabled(false);
    expect(await devices.list("user")).toEqual([
      expect.objectContaining({ deviceId: HOST_COMPUTER_DEVICE_ID, connected: false }),
    ]);
    computerHost = "docker";
    expect(await devices.list("user")).toEqual([]);
  });

  it("forgets the last answer once access is turned off and on again", async () => {
    const devices = gateway();
    await devices.list("user");
    computerHost = "docker";
    await devices.list("user");
    computerHost = "this-mac";
    server.setEnabled(false);
    expect(await devices.list("user")).toEqual([]);
  });

  it("drives the app the request names and refuses commands", async () => {
    const observed = await collect(
      gateway().request(
        "user",
        { method: "screenObserve", botId: "bot", app: "Notepad" },
        AbortSignal.timeout(5_000),
        HOST_COMPUTER_DEVICE_ID,
      ),
    );
    expect(observed).toEqual([{ app: "Notepad", tree: "[1] button Save" }]);
    expect(screen.observe).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "bot" }),
      "Notepad",
      { query: undefined },
    );

    await expect(
      collect(
        gateway().request(
          "user",
          { method: "execute", botId: "bot", command: { argv: ["whoami"] } },
          AbortSignal.timeout(5_000),
          HOST_COMPUTER_DEVICE_ID,
        ),
      ),
    ).rejects.toThrow("Only screen control");
  });

  it("reports the invalid action over HTTP without running the batch", async () => {
    await expect(
      collect(
        gateway().request(
          "user",
          {
            method: "screenAct",
            botId: "bot",
            app: "Notepad",
            actions: [
              { kind: "click", element: 0 },
              { kind: "scroll", direction: "up", y: 0 },
            ],
          },
          AbortSignal.timeout(5_000),
          HOST_COMPUTER_DEVICE_ID,
        ),
      ),
    ).rejects.toThrow(/actions\.1: scroll needs both x and y/);
    expect(screen.act).not.toHaveBeenCalled();
  });

  it("refuses the screen once bots stop running on this computer", async () => {
    const devices = gateway();
    computerHost = "docker";
    await expect(
      collect(
        devices.request(
          "user",
          {
            method: "screenAct",
            botId: "bot",
            app: "Notepad",
            actions: [{ kind: "click", element: 1 }],
          },
          AbortSignal.timeout(5_000),
          HOST_COMPUTER_DEVICE_ID,
        ),
      ),
    ).rejects.toThrow();
    expect(screen.act).not.toHaveBeenCalled();
  });

  it("prefers a paired computer and leaves its requests to it", async () => {
    const olderThanHost = new Date("2026-10-01T00:00:00Z");
    const newerThanHost = new Date("2026-12-15T00:00:00Z");
    const paired = (since: Date | null): UserDeviceGateway => ({
      list: async () => [],
      connected: async () => ({ deviceId: "laptop", name: "Laptop", platform: "darwin" }),
      pairedSince: async () => since,
      request: vi.fn(async function* () {
        yield "from laptop";
      }) as UserDeviceGateway["request"],
    });
    const older = gateway(paired(olderThanHost));
    expect(await older.pairedSince("user")).toEqual(grantedAt);
    expect(await older.pairedSince("user", HOST_COMPUTER_DEVICE_ID)).toEqual(grantedAt);
    expect(await gateway(paired(null)).pairedSince("user", "laptop")).toBeNull();
    expect((await older.connected("user"))?.deviceId).toBe("laptop");
    expect(
      await collect(
        older.request(
          "user",
          { method: "screenObserve", botId: "bot", app: "Notes" },
          AbortSignal.timeout(5_000),
          "laptop",
        ),
      ),
    ).toEqual(["from laptop"]);
    // The later consent time wins. An older paired computer does not outrank this host's epoch.
    expect(await gateway(paired(newerThanHost)).pairedSince("user")).toEqual(newerThanHost);
    expect(await gateway(paired(null)).pairedSince("user")).toEqual(grantedAt);
  });

  it("host-regrant-beats-older-paired-computer", async () => {
    const paired = (since: Date | null): UserDeviceGateway => ({
      list: async () => [],
      connected: async () => null,
      pairedSince: async () => since,
      request: () => (async function* () {})(),
    });
    expect(await gateway(paired(new Date("2026-10-01T00:00:00Z"))).pairedSince("user")).toEqual(
      grantedAt,
    );
    expect(await gateway(paired(new Date("2026-12-15T00:00:00Z"))).pairedSince("user")).toEqual(
      new Date("2026-12-15T00:00:00Z"),
    );
    expect(await gateway(paired(null)).pairedSince("user")).toEqual(grantedAt);
  });

  it("counts from the last settings write when access is on with no turn-on time", async () => {
    hostEnabledAt = null;
    expect(await gateway().pairedSince("user")).toEqual(settingsTouchedAt);
  });

  it("changes nothing off the desktop app's own server", () => {
    expect(withHostComputerScreen(undefined, { prisma, sandboxKind: "e2b", url: "x", token })).toBe(
      undefined,
    );
  });
});
