import { Duplex, Readable, Writable } from "node:stream";
import { resolveSupervisorToken } from "@rakazo/core/node/secrets-guard";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ exec: vi.fn(), inspect: vi.fn(), stdin: [] as string[] }));
vi.mock("dockerode", () => ({
  default: class {
    getContainer() {
      return mock;
    }
  },
}));

import { supervisorApp } from "./index.js";
import { BROWSER_EGRESS_PROXY_CONFIGURED_EXIT } from "./supervisor-logic.js";

const route = {
  relay: "wss://rakazo.example/api/devices/browser-egress",
  hosts: ["example.com"],
  ticket: "signed-ticket",
};

function authHeaders(screen: string, lease?: string, home = "home") {
  return {
    authorization: `Bearer ${resolveSupervisorToken(process.env)}`,
    "content-type": "application/json",
    "x-rakazo-bot-id": home,
    "x-rakazo-space-id": "space",
    "x-rakazo-screen-id": screen,
    ...(lease ? { "x-rakazo-screen-lease-id": lease } : {}),
  };
}

function makeExecResult(exitCode = 0, stdout = "") {
  return {
    start: async () =>
      Duplex.from({
        readable: Readable.from([Buffer.from(stdout)]),
        writable: new Writable({
          write(chunk, _encoding, callback) {
            mock.stdin.push(String(chunk));
            callback();
          },
        }),
      }),
    inspect: async () => ({ ExitCode: exitCode }),
  };
}

beforeEach(() => {
  mock.exec.mockReset();
  mock.inspect.mockReset();
  mock.stdin.length = 0;
  mock.inspect.mockResolvedValue({
    State: { Running: true, StartedAt: "2026-01-01T00:00:00Z" },
    Config: {
      Labels: { "rakazo.managed": "true", "rakazo.botId": "home", "rakazo.spaceId": "space" },
    },
  });
  mock.exec.mockImplementation(async (options: { Cmd: string[] }) =>
    makeExecResult(
      0,
      options.Cmd.includes("/usr/local/bin/rakazo-page-browser")
        ? JSON.stringify({
            ok: true,
            url: "https://example.test",
            title: "Fixture",
            tree: "",
            elements: [],
          })
        : "",
    ),
  );
});

describe("supervisor browser egress route", () => {
  it("installs the route with stdin payload and forces the next screen call to restart Chromium", async () => {
    const id = "egress-install-restart";
    const first = await supervisorApp.request(`/computers/${id}/browser`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:1"),
      body: JSON.stringify({ command: "snapshot" }),
    });
    expect(first.status).toBe(200);
    mock.exec.mockClear();
    mock.stdin.length = 0;

    const install = await supervisorApp.request(`/computers/${id}/browser-egress`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:2"),
      body: JSON.stringify(route),
    });
    expect(install.status).toBe(200);
    expect(await install.json()).toEqual({ active: true });
    expect(mock.stdin.join("")).toBe(JSON.stringify({ ...route, lease: "run:2" }));
    expect(mock.exec).toHaveBeenCalledTimes(1);
    expect(mock.exec.mock.calls[0]?.[0]?.Cmd.join(" ")).toContain("exec rakazo-browser-egress");

    mock.exec.mockClear();
    const afterInstall = await supervisorApp.request(`/computers/${id}/browser`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:2"),
      body: JSON.stringify({ command: "snapshot" }),
    });
    expect(afterInstall.status).toBe(200);
    // Slot ensuredAt was cleared, so ensureScreenCommand runs again before the page browser helper.
    expect(mock.exec.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mock.exec.mock.calls[0]?.[0]?.Cmd.join(" ")).toContain("browser-egress-");
  });

  it("initializes the screen registry before installing so the first screen call does not reset the route", async () => {
    const id = "egress-before-screen";
    const install = await supervisorApp.request(`/computers/${id}/browser-egress`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:1"),
      body: JSON.stringify(route),
    });
    expect(install.status).toBe(200);
    expect(await install.json()).toEqual({ active: true });
    // First exec resets stale pre-boot runtime; second installs rakazo-browser-egress.
    expect(mock.exec).toHaveBeenCalledTimes(2);
    expect(mock.exec.mock.calls[1]?.[0]?.Cmd.join(" ")).toContain("exec rakazo-browser-egress");

    mock.exec.mockClear();
    const firstBrowser = await supervisorApp.request(`/computers/${id}/browser`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:1"),
      body: JSON.stringify({ command: "snapshot" }),
    });
    expect(firstBrowser.status).toBe(200);
    // No resetDesktopRuntimeCommand should run now; only ensureScreenCommand + page-browser.
    const scripts = mock.exec.mock.calls.map((call) => call[0]?.Cmd.join(" ") ?? "");
    expect(scripts.some((script) => script.includes("browser-egress-*"))).toBe(false);
  });

  it("rejects non-wss relay URLs and foreign computer identities before executing", async () => {
    const badScheme = await supervisorApp.request("/computers/egress-bad-url/browser-egress", {
      method: "POST",
      headers: authHeaders("bot-a", "run:1"),
      body: JSON.stringify({ ...route, relay: "ws://rakazo.example/api/devices/browser-egress" }),
    });
    expect(badScheme.status).toBe(400);
    expect(mock.exec).not.toHaveBeenCalled();

    const foreign = await supervisorApp.request("/computers/egress-foreign/browser-egress", {
      method: "POST",
      headers: authHeaders("bot-a", "run:1", "other-home"),
      body: JSON.stringify(route),
    });
    expect(foreign.status).toBe(403);
    expect(mock.exec).not.toHaveBeenCalled();
  });

  it("reports missing binary (78) and operator proxy (79) as inactive", async () => {
    const id = "egress-exit-codes";
    mock.exec
      .mockResolvedValueOnce(makeExecResult(0))
      .mockResolvedValueOnce(makeExecResult(78))
      .mockResolvedValueOnce(makeExecResult(BROWSER_EGRESS_PROXY_CONFIGURED_EXIT));

    const unsupported = await supervisorApp.request(`/computers/${id}/browser-egress`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:1"),
      body: JSON.stringify(route),
    });
    expect(unsupported.status).toBe(200);
    expect(await unsupported.json()).toEqual({ active: false });

    const operatorProxy = await supervisorApp.request(`/computers/${id}/browser-egress`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:2"),
      body: JSON.stringify(route),
    });
    expect(operatorProxy.status).toBe(200);
    expect(await operatorProxy.json()).toEqual({ active: false, operatorProxy: true });
  });

  it("refuses an older lease against a newer screen slot", async () => {
    const id = "egress-stale-lease";
    await supervisorApp.request(`/computers/${id}/browser`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:2"),
      body: JSON.stringify({ command: "snapshot" }),
    });
    mock.exec.mockClear();

    const stale = await supervisorApp.request(`/computers/${id}/browser-egress`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:1"),
      body: JSON.stringify(route),
    });
    expect(stale.status).toBe(500);
    expect(mock.exec).not.toHaveBeenCalled();
  });

  it("retires browser egress on warm release both with and without an allocated screen slot", async () => {
    const id = "egress-warm-release";
    // Release before any screen slot exists (e.g. fallback to cloud right after install).
    const preSlotRelease = await supervisorApp.request(`/computers/${id}/screen`, {
      method: "DELETE",
      headers: {
        ...authHeaders("bot-a", "run:1"),
        "x-rakazo-preserve-screen": "1",
        "x-rakazo-browser-egress-active": "1",
      },
    });
    expect(preSlotRelease.status).toBe(200);
    expect(mock.exec).toHaveBeenCalledTimes(1);
    expect(mock.exec.mock.calls[0]?.[0]?.Cmd.join(" ")).toContain("rakazo-browser-egress --stop");

    // Now allocate a screen, then warm-release with browser egress active.
    await supervisorApp.request(`/computers/${id}/browser`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:2"),
      body: JSON.stringify({ command: "snapshot" }),
    });
    mock.exec.mockClear();

    const warmRelease = await supervisorApp.request(`/computers/${id}/screen`, {
      method: "DELETE",
      headers: {
        ...authHeaders("bot-a", "run:2"),
        "x-rakazo-preserve-screen": "1",
        "x-rakazo-browser-egress-active": "1",
      },
    });
    expect(warmRelease.status).toBe(200);
    const scripts = mock.exec.mock.calls.map((call) => call[0]?.Cmd.join(" ") ?? "");
    expect(scripts.some((script) => script.includes("rakazo-browser-egress --stop"))).toBe(true);
  });

  it("falls back to full screen teardown when retiring browser egress fails on warm release", async () => {
    const id = "egress-warm-release-fallback";
    await supervisorApp.request(`/computers/${id}/browser`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:1"),
      body: JSON.stringify({ command: "snapshot" }),
    });
    mock.exec.mockReset();
    mock.exec
      .mockResolvedValueOnce(makeExecResult(0)) // interactiveScreenCommand(false)
      .mockResolvedValueOnce(makeExecResult(1, "browser still running")) // retireBrowserEgressCommand fails
      .mockResolvedValueOnce(makeExecResult(0)); // stopExtraScreenCommand fallback

    const release = await supervisorApp.request(`/computers/${id}/screen`, {
      method: "DELETE",
      headers: {
        ...authHeaders("bot-a", "run:1"),
        "x-rakazo-preserve-screen": "1",
        "x-rakazo-browser-egress-active": "1",
      },
    });
    expect(release.status).toBe(200);
    expect(mock.exec).toHaveBeenCalledTimes(3);
    expect(mock.exec.mock.calls[2]?.[0]?.Cmd.join(" ")).toContain("browser-launch-1");
  });

  it("does not tear down a newer browser egress route when a stale lease tries to set up a screen", async () => {
    const id = "egress-stale-ensure-75";
    await supervisorApp.request(`/computers/${id}/browser-egress`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:2"),
      body: JSON.stringify(route),
    });
    mock.exec.mockClear();

    const stale = await supervisorApp.request(`/computers/${id}/browser`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:1"),
      body: JSON.stringify({ command: "snapshot" }),
    });
    expect(await stale.json()).toMatchObject({
      ok: false,
      error: expect.stringContaining("newer execution"),
    });
    // Refused before running any container command or tearing down the newer lease's route.
    expect(mock.exec).not.toHaveBeenCalled();
  });

  it("clears a stale browser egress route when a newer cloud lease takes over the screen", async () => {
    const id = "egress-newer-cloud-clears";
    await supervisorApp.request(`/computers/${id}/browser-egress`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:1"),
      body: JSON.stringify(route),
    });
    await supervisorApp.request(`/computers/${id}/browser`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:1"),
      body: JSON.stringify({ command: "snapshot" }),
    });
    mock.exec.mockClear();

    const cloudRun = await supervisorApp.request(`/computers/${id}/browser`, {
      method: "POST",
      headers: authHeaders("bot-a", "run:2"),
      body: JSON.stringify({ command: "snapshot" }),
    });
    expect(cloudRun.status).toBe(200);
    const scripts = mock.exec.mock.calls.map((call) => call[0]?.Cmd.join(" ") ?? "");
    expect(scripts.some((script) => script.includes("rakazo-browser-egress --stop"))).toBe(true);
  });
});
