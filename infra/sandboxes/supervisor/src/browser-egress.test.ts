import { Duplex } from "node:stream";
import { resolveSupervisorToken } from "@rakazo/core/node/secrets-guard";
import { afterEach, describe, expect, it, vi } from "vitest";
import { supervisorApp } from "./index.js";

const mock = vi.hoisted(() => ({ inspect: vi.fn(), exec: vi.fn(), stats: vi.fn() }));
vi.mock("dockerode", () => ({
  default: class {
    getContainer() {
      return mock;
    }
  },
}));

const baseHeaders = {
  authorization: `Bearer ${resolveSupervisorToken(process.env)}`,
  "content-type": "application/json",
  "x-rakazo-bot-id": "bot",
  "x-rakazo-space-id": "space",
};
const route = {
  relay: "wss://relay.example.com/ws",
  ticket: "ticket-1",
  hosts: ["example.com"],
};
const managed = {
  Config: {
    Labels: { "rakazo.managed": "true", "rakazo.botId": "bot", "rakazo.spaceId": "space" },
  },
  State: { Running: true },
};

function stubExecExit(exitCode: number) {
  mock.inspect.mockResolvedValue(managed);
  mock.stats.mockResolvedValue({ pids_stats: {}, memory_stats: {} });
  mock.exec.mockResolvedValue({
    start: vi.fn(
      async () =>
        new Duplex({
          read() {},
          write(_chunk, _encoding, callback) {
            callback();
          },
          final(callback) {
            callback();
            this.push(null);
          },
        }),
    ),
    inspect: vi.fn(async () => ({ ExitCode: exitCode })),
  });
}

describe("POST /computers/:id/browser-egress", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("rejects malformed route payloads", async () => {
    const response = await supervisorApp.request("/computers/computer/browser-egress", {
      method: "POST",
      headers: { ...baseHeaders, "x-rakazo-screen-lease-id": "lease-1" },
      body: JSON.stringify({ relay: "not-a-url", ticket: "", hosts: [] }),
    });
    expect(response.status).toBe(400);
    expect(mock.exec).not.toHaveBeenCalled();
  });

  it("returns installed: false without running a command when screen lease is missing", async () => {
    const response = await supervisorApp.request("/computers/computer/browser-egress", {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify(route),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ installed: false });
    expect(mock.exec).not.toHaveBeenCalled();
  });

  it("returns installed: true on exit 0 and 500 on unexpected failure", async () => {
    stubExecExit(0);
    const ok = await supervisorApp.request("/computers/computer/browser-egress", {
      method: "POST",
      headers: { ...baseHeaders, "x-rakazo-screen-lease-id": "lease-1" },
      body: JSON.stringify(route),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ installed: true });

    stubExecExit(1);
    const failed = await supervisorApp.request("/computers/computer/browser-egress", {
      method: "POST",
      headers: { ...baseHeaders, "x-rakazo-screen-lease-id": "lease-1" },
      body: JSON.stringify(route),
    });
    expect(failed.status).toBe(500);
  });

  it("returns installed: false when the container reports missing helper (78) or operator proxy (79)", async () => {
    for (const exitCode of [78, 79]) {
      stubExecExit(exitCode);
      const response = await supervisorApp.request("/computers/computer/browser-egress", {
        method: "POST",
        headers: { ...baseHeaders, "x-rakazo-screen-lease-id": "lease-1" },
        body: JSON.stringify(route),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ installed: false });
    }
  });
});
