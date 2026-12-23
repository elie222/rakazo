import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import type { DeviceTokenCipher } from "./user-device.js";
import { savePairedDevice } from "./user-device.js";
import { createWindowDevices } from "./window-devices.js";

vi.mock("electron", () => ({ app: {}, BrowserWindow: {}, dialog: {}, shell: {} }));

const origin = "https://rakazo.example.com";
const cipher: DeviceTokenCipher = {
  available: async () => true,
  encrypt: async (value) => Buffer.from(value),
  decrypt: async (value) => value.toString(),
};

let userDataDir: string;
beforeEach(async () => {
  userDataDir = await mkdtemp(path.join(tmpdir(), "rakazo-window-devices-"));
});
afterEach(async () => {
  desktop.mainWindow = null;
  await rm(userDataDir, { recursive: true, force: true, maxRetries: 5 });
});

function fakeWindow() {
  const send = vi.fn();
  const win = { isDestroyed: () => false, once: vi.fn(), webContents: { send, session: {} } };
  return { win: win as unknown as BrowserWindow, send };
}

it("tells a window its MCP servers changed only once its page may read them", async () => {
  await savePairedDevice(
    userDataDir,
    origin,
    { token: "device-token", deviceId: "device-1", userId: "user-1" },
    cipher,
  );
  const server = (id: string) => ({
    id,
    name: "Demo",
    tools: [],
    userId: "user-1",
    spaceId: "space-1",
    configPath: "/synthetic/.mcp.json",
    entry: "demo",
    salt: "salt",
    digest: "digest",
  });
  const [first, second] = ["0123456789abcdef", "fedcba9876543210"] as const;
  const state = { approvals: [server(first), server(second)], started: [] };
  const key = createHash("sha256").update(origin).digest("hex").slice(0, 32);
  await writeFile(
    path.join(userDataDir, "devices", `${key}.local-mcp.json`),
    Buffer.from(JSON.stringify(state)).toString("base64"),
  );
  const devices = createWindowDevices({
    userDataDir,
    cipher,
    device: async () => ({ name: "Laptop", platform: "darwin" }),
    confirm: async () => false,
    localMcpPrompts: () => ({ chooseConfig: async () => null, approve: async () => "stop" }),
    connect: () => ({ close: () => undefined, cancelAll: () => undefined }),
  });
  const owner = fakeWindow();
  desktop.mainWindow = owner.win;
  const access = devices.select(origin)!;
  await vi.waitFor(async () => expect(await access.localMcpServers(origin)).toHaveLength(2));

  await access.removeLocalMcpServer(origin, first);
  expect(owner.send).toHaveBeenCalledOnce();

  const other = fakeWindow();
  desktop.mainWindow = other.win;
  await access.removeLocalMcpServer(origin, second);
  expect(owner.send).toHaveBeenCalledOnce();
  expect(other.send).not.toHaveBeenCalled();

  desktop.mainWindow = owner.win;
  devices.select(origin);
  expect(owner.send).toHaveBeenCalledTimes(2);
  devices.select(origin);
  expect(owner.send).toHaveBeenCalledTimes(2);
  devices.close();
});
