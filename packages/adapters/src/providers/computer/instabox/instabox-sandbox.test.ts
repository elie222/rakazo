import { InstaboxError } from "@insforge/instabox-sdk";
import type { PageBrowserCommand } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { installPageBrowserCommand } from "../../../browser/page-browser-install.js";
import type { RemoteDesktopSdk } from "../../../computers/sandbox/remote-desktop-sandbox.js";
import { RemoteDesktopSandboxProvider } from "../../../computers/sandbox/remote-desktop-sandbox.js";
import {
  isSandboxGoneError,
  SandboxPausedError,
} from "../../../computers/sandbox/sandbox-errors.js";
import {
  assertSandboxWorkspaceContract,
  MachineRecords,
  settleMachineCleanup,
} from "../../../computers/sandbox/sandbox-test-support.js";
import { ComputerBrowserProvider } from "../../../computers/screens/computer-browser.js";
import type { InstaboxApi } from "./instabox-sandbox.js";
import { INSTABOX_COMPUTER_TEMPLATE, instaboxSdk } from "./instabox-sandbox.js";
import { emulatedInstabox, InstaboxEmulator } from "./instabox-sandbox.test-support.js";

const ctx = {
  operationId: "test",
  traceId: "test",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};
const request = { botId: "bot", homePath: "/unused" };

async function started(emulator = new InstaboxEmulator()) {
  const { provider } = emulatedInstabox(emulator);
  const instabox = provider();
  const computer = await instabox.provision(request, ctx);
  await instabox.prepare(computer, ctx);
  return { emulator, provider: instabox, computer };
}

async function run(
  provider: Awaited<ReturnType<typeof started>>["provider"],
  computer: Awaited<ReturnType<typeof started>>["computer"],
  timeoutMs: number,
  context = ctx,
) {
  const events = [];
  for await (const event of provider.execute(
    computer,
    { argv: ["sleep", "infinity"], timeoutMs },
    context,
  ))
    events.push(event);
  return events;
}

describe("instabox computer backend", () => {
  it("retries instaboxSdk lazy loading after a transient load failure", async () => {
    let attempts = 0;
    const sdk = instaboxSdk("fake-key", undefined, async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("sdk load failed");
      return {
        connect: vi.fn(async () => ({
          sandboxId: "box-1",
          getInfo: vi.fn(async () => ({ state: "running" })),
        })),
      } as unknown as InstaboxApi;
    });
    const options = { apiKey: "fake-key", signal: new AbortController().signal };
    await expect(sdk.isRunning!("box-1", options)).rejects.toThrow("sdk load failed");
    await expect(sdk.isRunning!("box-1", options)).resolves.toBe(true);
    expect(attempts).toBe(2);
  });

  it("starts a desktop computer with its home linked and its gateway published", async () => {
    const { emulator, provider, computer } = await started();
    expect(provider.describe()).toMatchObject({
      id: "instabox",
      capabilities: { graphical: true },
    });
    expect(provider.billsWhileRunning()).toBe(true);
    expect(computer).toMatchObject({ kind: "instabox", fresh: true });
    const machine = emulator.computers.get(computer.id)!;
    expect(machine.template).toBe(INSTABOX_COMPUTER_TEMPLATE);
    expect(machine.metadata).toMatchObject({ botId: "bot", rakazo: "computer" });
    expect(machine.published).toEqual(new Set([6100]));
    expect(emulator.commands[0]).toContain("ln -s");
    const screen = await provider.connectScreen(computer, { view: "stream" }, ctx);
    expect(new URL(screen.url!).host).toBe(`6100-${computer.id.slice(2)}.instabox.test`);
  });

  it("keeps the workspace contract", async () => {
    const { provider, computer } = await started();
    await assertSandboxWorkspaceContract(provider, computer, ctx);
  });

  it("lists names with spaces, and directories", async () => {
    const { emulator, provider, computer } = await started();
    await provider.writeFile(
      computer,
      { path: "notes/a b.txt", content: new TextEncoder().encode("hi") },
      ctx,
    );
    const { files } = emulator.computers.get(computer.id)!;
    files.set("/home/user/rakazo-home/notes/deep/x", { content: new Uint8Array(1), mode: 0o644 });
    expect(await provider.listFiles(computer, "notes", ctx)).toEqual([
      { path: "notes/a b.txt", kind: "file", size: 2 },
      { path: "notes/deep", kind: "dir", size: 4096 },
    ]);
  });

  it("pauses on stop, resumes on the next start, and deletes on destroy", async () => {
    const { emulator, provider, computer } = await started();
    await provider.stop(computer, ctx);
    expect(emulator.computers.get(computer.id)!.state).toBe("suspended");
    expect(await provider.isRunning(computer, ctx)).toBe(false);
    await provider.stop(computer, ctx);
    const resumed = await provider.provision(
      { ...request, providerRef: computer.id, providerKind: "instabox" },
      ctx,
    );
    expect(resumed).toMatchObject({ id: computer.id, fresh: false });
    expect(emulator.computers.get(computer.id)!.state).toBe("running");
    await provider.destroy(computer, ctx);
    expect(emulator.computers.has(computer.id)).toBe(false);
    await expect(provider.destroy(computer, ctx)).resolves.toBeUndefined();
    await expect(provider.stop(computer, ctx)).resolves.toBeUndefined();
  });

  it("keeps an idle-paused disk until an explicit start resumes it", async () => {
    const { emulator, computer } = await started();
    emulator.computers.get(computer.id)!.state = "suspended";
    const elsewhere = emulatedInstabox(emulator).provider();
    await expect(elsewhere.connectScreen(computer, { view: "stream" }, ctx)).rejects.toBeInstanceOf(
      SandboxPausedError,
    );
    expect(await elsewhere.isStopped(computer, ctx)).toBe(true);
    const resumed = await elsewhere.provision(
      { ...request, providerRef: computer.id, providerKind: "instabox" },
      ctx,
    );
    expect(resumed).toMatchObject({ id: computer.id, fresh: false });
    expect(await elsewhere.isStopped(computer, ctx)).toBe(false);
  });

  it("replaces a deleted computer, but not one missing a file", async () => {
    const { emulator, provider, computer } = await started();
    await expect(provider.readFile(computer, "missing.txt", ctx)).rejects.toSatisfy(
      (error) => !isSandboxGoneError(error),
    );
    emulator.computers.delete(computer.id);
    await expect(provider.isRunning(computer, ctx)).resolves.toBe(false);
    const replaced = await provider.provision(
      { ...request, providerRef: computer.id, providerKind: "instabox" },
      ctx,
    );
    expect(replaced.id).not.toBe(computer.id);
    expect(replaced.fresh).toBe(true);
  });

  it("reports a rate limit as one", async () => {
    const emulator = new InstaboxEmulator();
    emulator.rateLimited = 1;
    const { provider } = emulatedInstabox(emulator);
    await expect(provider().provision(request, ctx)).rejects.toMatchObject({
      name: "SandboxRateLimitError",
    });
  });

  it("deletes a new computer whose setup failed", async () => {
    const emulator = new InstaboxEmulator();
    emulator.fails = (command) => command.includes("ln -s");
    const { provider } = emulatedInstabox(emulator);
    await expect(provider().provision(request, ctx)).rejects.toThrow("permission denied");
    expect(emulator.computers.size).toBe(0);
  });

  it("ends a command at its deadline with exit 124", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("infinity");
    const events = await run(provider, computer, 50);
    expect(events.at(-1)).toEqual({ type: "exit", code: 124 });
    expect(emulator.killedJobs).toHaveLength(1);
    expect(emulator.computers.get(computer.id)!.state).toBe("running");
  });

  it("kills a cancelled command instead of only closing its stream", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("infinity");
    const controller = new AbortController();
    const finished = run(provider, computer, 60_000, { ...ctx, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(emulator.requests).toContain(`run ${computer.id} background`);
    controller.abort();
    const events = await finished;
    expect(events.at(-1)).toEqual({ type: "exit", code: 130 });
    expect(emulator.killedJobs).toHaveLength(1);
    expect(emulator.requests.some((request) => request.startsWith("pause "))).toBe(false);
  });

  it("runs a command past ten minutes as a job, and kills it when the run is cancelled", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("infinity");
    const controller = new AbortController();
    const finished = run(provider, computer, 11 * 60_000, { ...ctx, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(emulator.requests).toContain(`run ${computer.id} background`);
    controller.abort();
    const events = await finished;
    expect(events.at(-1)).toEqual({ type: "exit", code: 130 });
    expect(emulator.killedJobs).toHaveLength(1);
  });

  it("pauses the computer when a cancelled job's kill is rejected", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("infinity");
    emulator.jobKill = () => new Error("kill unavailable");
    const controller = new AbortController();
    const finished = run(provider, computer, 60_000, { ...ctx, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await expect(finished).rejects.toMatchObject({ name: "SandboxUnsafeStopError" });
    expect(emulator.killedJobs).toHaveLength(3);
    const fenceAt = emulator.requests.indexOf(`fence ${computer.id}`);
    const pauseAt = emulator.requests.indexOf(`pause ${computer.id}`);
    expect(fenceAt).toBeGreaterThanOrEqual(0);
    expect(pauseAt).toBeGreaterThan(fenceAt);
    expect(emulator.computers.get(computer.id)!.state).toBe("suspended");
  });

  it("keeps the computer running when a timed-out job had already exited", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("infinity");
    emulator.jobKill = () => false;
    const events = await run(provider, computer, 50);
    expect(events.at(-1)).toEqual({ type: "exit", code: 124 });
    expect(emulator.killedJobs).toHaveLength(1);
    expect(emulator.computers.get(computer.id)!.state).toBe("running");
  });

  it("retries a job kill that fails once", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("infinity");
    let attempts = 0;
    emulator.jobKill = () => {
      attempts += 1;
      return attempts === 1 ? new Error("temporary failure") : true;
    };
    const events = await run(provider, computer, 50);
    expect(events.at(-1)).toEqual({ type: "exit", code: 124 });
    expect(emulator.killedJobs).toHaveLength(2);
    expect(emulator.computers.get(computer.id)!.state).toBe("running");
  });

  it("reports a computer deleted during a command as gone", async () => {
    const { emulator, provider, computer } = await started();
    emulator.computers.delete(computer.id);
    await expect(run(provider, computer, 1_000)).rejects.toSatisfy(isSandboxGoneError);
  });

  it("keeps the computer when a liveness check is rate limited", async () => {
    vi.useFakeTimers();
    try {
      const { emulator, provider, computer } = await started();
      const connects = emulator.requests.filter((request) => request.startsWith("connect "));
      emulator.rateLimited = 1;
      await vi.advanceTimersByTimeAsync(61_000);
      await expect(provider.listFiles(computer, "", ctx)).resolves.toEqual([]);
      expect(emulator.requests.filter((request) => request.startsWith("connect "))).toEqual(
        connects,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("instabox computer sizes", () => {
  const sizeOf = (emulator: InstaboxEmulator, id: string) => emulator.computers.get(id)!.spec;

  it("starts a new computer at the plan's size, leaving standard to instabox's default", async () => {
    const emulator = new InstaboxEmulator();
    const provider = emulatedInstabox(emulator).provider();
    const large = await provider.provision({ ...request, size: "large" }, ctx);
    const standard = await provider.provision({ ...request, size: "standard" }, ctx);
    expect(large.size).toBe("large");
    expect(standard.size).toBe("standard");
    expect(sizeOf(emulator, large.id)).toEqual({ vcpus: 8, memMiB: 16384 });
    expect(sizeOf(emulator, standard.id)).toEqual({ vcpus: 4, memMiB: 8192 });
    expect(emulator.requests.filter((name) => name.startsWith("create "))).toEqual([
      "create agent-browser 8/16384",
      "create agent-browser",
    ]);
  });

  it("reports a size the account's plan does not offer as unavailable", async () => {
    const emulator = new InstaboxEmulator();
    emulator.allowedSpecs = ["4/8192"];
    const provider = emulatedInstabox(emulator).provider();
    await expect(provider.provision({ ...request, size: "large" }, ctx)).rejects.toMatchObject({
      name: "SandboxSizeUnavailableError",
      reason: "not_offered",
    });
    expect(emulator.computers.size).toBe(0);
  });

  it("moves a stopped computer to the plan's size when it starts again", async () => {
    const { emulator, provider, computer } = await started();
    await provider.stop(computer, ctx);
    const resumed = await provider.provision(
      { ...request, providerRef: computer.id, providerKind: "instabox", size: "large" },
      ctx,
    );
    expect(resumed).toMatchObject({ id: computer.id, fresh: false, size: "large" });
    expect(sizeOf(emulator, computer.id)).toEqual({ vcpus: 8, memMiB: 16384 });
    expect(emulator.computers.get(computer.id)!.state).toBe("running");
  });

  it("keeps a running computer at the size it has", async () => {
    const { emulator, provider, computer } = await started();
    await provider.provision(
      { ...request, providerRef: computer.id, providerKind: "instabox", size: "large" },
      ctx,
    );
    expect(emulator.requests.some((name) => name.startsWith("resize "))).toBe(false);
    expect(sizeOf(emulator, computer.id)).toEqual({ vcpus: 4, memMiB: 8192 });
  });

  it("reports a computer that could not start at the new size as unavailable, at its old size", async () => {
    const { emulator, provider, computer } = await started();
    emulator.resizeFails = true;
    await provider.stop(computer, ctx);
    const reconnect = { ...request, providerRef: computer.id, providerKind: "instabox" as const };
    await expect(provider.provision({ ...reconnect, size: "large" }, ctx)).rejects.toMatchObject({
      name: "SandboxSizeUnavailableError",
    });
    expect(sizeOf(emulator, computer.id)).toEqual({ vcpus: 4, memMiB: 8192 });
    // The lifecycle then starts it at the size it has.
    await expect(provider.provision(reconnect, ctx)).resolves.toMatchObject({
      fresh: false,
      size: "standard",
    });
  });

  it("surfaces a resize failure that is not about the size instead of falling back", async () => {
    const { emulator, provider, computer } = await started();
    await provider.stop(computer, ctx);
    const outage = new InstaboxError("upstream unavailable", { status: 503, code: "unavailable" });
    emulator.resizeError = outage;
    const reconnect = { ...request, providerRef: computer.id, providerKind: "instabox" as const };
    await expect(provider.provision({ ...reconnect, size: "large" }, ctx)).rejects.toBe(outage);
  });
});

describe("instabox page tools", () => {
  const fill: PageBrowserCommand = {
    command: "act",
    actions: [
      {
        kind: "fill",
        ref: "e1",
        text: "fake-vault-password",
        origin: "https://example.com",
        field: "password",
      },
    ],
  };
  const pageFiles = (emulator: InstaboxEmulator, id: string) =>
    [...emulator.computers.get(id)!.files.keys()].filter((path) =>
      path.startsWith("/tmp/rakazo-page-input-"),
    );

  it("offers the page tools, which a remote desktop leaves off by default", async () => {
    const { provider } = await started();
    expect(new ComputerBrowserProvider({ sandbox: provider }).describe().capabilities.page).toBe(
      true,
    );
    const other = new RemoteDesktopSandboxProvider({
      id: "novita",
      label: "Novita",
      apiKey: "test",
      sdk: {} as RemoteDesktopSdk,
      template: "desktop",
      isTimeoutError: () => false,
    });
    expect(other.pageBrowser).toBeUndefined();
  });

  it("installs the page tools from a file, since the installer is longer than a command may be", async () => {
    const emulator = new InstaboxEmulator();
    let written = "";
    emulator.onWrite = (_path, data) => {
      written = new TextDecoder().decode(data);
    };
    const { computer } = await started(emulator);
    const installer = installPageBrowserCommand();
    expect(Buffer.byteLength(installer)).toBeGreaterThan(65_536);
    const script = emulator.requests
      .find((name) => name.startsWith("write /tmp/rakazo-page-browser-"))
      ?.slice("write ".length);
    expect(script).toBeDefined();
    expect(written).toBe(installer);
    expect(emulator.computers.get(computer.id)!.files.has(script!)).toBe(false);
    const install = emulator.commands.find((command) => command.includes(script!));
    expect(install).toMatch(/^bash -c /);
    expect(install).toContain("rm -f --");
  });

  it.each(["transfer", "run", "rejected command"])(
    "keeps the desktop when the page tools fail to install (%s)",
    async (failure) => {
      const emulator = new InstaboxEmulator();
      if (failure === "transfer") emulator.writeError = new Error("transfer failed");
      else
        emulator.fails = (command) => {
          if (!command.startsWith("bash -c 'status=0; bash ")) return false;
          if (failure === "rejected command") throw new Error("command failed");
          return true;
        };
      const { provider, computer } = await started(emulator);
      expect(
        [...emulator.computers.get(computer.id)!.files.keys()].filter((path) =>
          path.startsWith("/tmp/rakazo-page-browser-"),
        ),
      ).toEqual([]);
      emulator.fails = () => false;
      const events = [];
      for await (const event of provider.execute(computer, { argv: ["echo", "ok"] }, ctx))
        events.push(event);
      expect(events).toEqual([
        { type: "stdout", data: "ok\n" },
        { type: "exit", code: 0 },
      ]);
    },
  );

  it.each(["transfer", "rejected command", "nonzero command"])(
    "propagates cancellation during installer %s and removes the script",
    async (stage) => {
      const emulator = new InstaboxEmulator();
      const controller = new AbortController();
      const reason = new Error("prepare cancelled");
      const { provider: create } = emulatedInstabox(emulator);
      const provider = create();
      const computer = await provider.provision(request, ctx);
      if (stage === "transfer") {
        emulator.onWrite = () => {
          controller.abort(reason);
          throw reason;
        };
      } else {
        emulator.fails = (command) => {
          if (!command.startsWith("bash -c 'status=0; bash ")) return false;
          controller.abort(reason);
          if (stage === "rejected command") throw reason;
          return true;
        };
      }
      await expect(provider.prepare(computer, { ...ctx, signal: controller.signal })).rejects.toBe(
        reason,
      );
      expect(
        [...emulator.computers.get(computer.id)!.files.keys()].filter((path) =>
          path.startsWith("/tmp/rakazo-page-browser-"),
        ),
      ).toEqual([]);
    },
  );

  it("bounds a stalled installer upload and removes the partial file", async () => {
    vi.useFakeTimers();
    try {
      const emulator = new InstaboxEmulator();
      const { provider: create } = emulatedInstabox(emulator);
      const provider = create();
      const computer = await provider.provision(request, ctx);
      emulator.onWrite = (_path, _data, signal) =>
        new Promise<void>((_resolve, reject) => {
          signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
        });
      const preparing = provider.prepare(computer, ctx);
      await vi.advanceTimersByTimeAsync(121_000);
      await preparing;
      expect(
        [...emulator.computers.get(computer.id)!.files.keys()].filter((path) =>
          path.startsWith("/tmp/rakazo-page-browser-"),
        ),
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a stalled install after two minutes and keeps the desktop", async () => {
    vi.useFakeTimers();
    try {
      const emulator = new InstaboxEmulator();
      emulator.hangs = (command) => command.startsWith("bash -c 'status=0; bash ");
      const { provider: create } = emulatedInstabox(emulator);
      const provider = create();
      const computer = await provider.provision(request, ctx);
      let prepared = false;
      const preparing = provider.prepare(computer, ctx).then(() => {
        prepared = true;
      });
      await vi.advanceTimersByTimeAsync(119_000);
      expect(prepared).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      await preparing;
      expect(emulator.killedJobs).toEqual([expect.stringMatching(/^bash -c 'status=0; bash /)]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not report a computer deleted during the install as prepared", async () => {
    const emulator = new InstaboxEmulator();
    const { provider: create } = emulatedInstabox(emulator);
    const provider = create();
    const computer = await provider.provision(request, ctx);
    emulator.onWrite = (path) => {
      if (path.startsWith("/tmp/rakazo-page-browser-")) emulator.computers.delete(computer.id);
    };
    const failure = await provider.prepare(computer, ctx).catch((error: unknown) => error);
    expect(isSandboxGoneError(failure)).toBe(true);
  });

  it("reports a computer lost between installation and cleanup", async () => {
    const emulator = new InstaboxEmulator();
    const { provider: create } = emulatedInstabox(emulator);
    const provider = create();
    const computer = await provider.provision(request, ctx);
    emulator.fails = (command) => {
      if (command.startsWith("bash -c 'status=0; bash ")) {
        emulator.computers.delete(computer.id);
      }
      return false;
    };
    const failure = await provider.prepare(computer, ctx).catch((error: unknown) => error);
    expect(isSandboxGoneError(failure)).toBe(true);
  });

  it("keeps an early unsafe installer failure suspended without cleanup", async () => {
    const emulator = new InstaboxEmulator();
    const { provider: create } = emulatedInstabox(emulator);
    const provider = create();
    const computer = await provider.provision(request, ctx);
    emulator.fails = (command) => {
      if (command.startsWith("bash -c 'status=0; bash ")) throw new Error("connection lost");
      return false;
    };
    emulator.jobKill = () => new Error("kill unavailable");
    const failure = await provider.prepare(computer, ctx).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: "SandboxUnsafeStopError" });
    expect(emulator.computers.get(computer.id)!.state).toBe("suspended");
    expect(
      emulator.commands.some(
        (command) =>
          command.startsWith("bash -c 'rm -f --") && command.includes("/tmp/rakazo-page-browser-"),
      ),
    ).toBe(false);
  });

  it("does not report a computer paused for an installer it could not stop as prepared", async () => {
    vi.useFakeTimers();
    try {
      const emulator = new InstaboxEmulator();
      emulator.hangs = (command) => command.startsWith("bash -c 'status=0; bash ");
      emulator.jobKill = () => new Error("kill unavailable");
      const { provider: create } = emulatedInstabox(emulator);
      const provider = create();
      const computer = await provider.provision(request, ctx);
      const preparing = provider.prepare(computer, ctx).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(125_000);
      expect(await preparing).toMatchObject({ name: "SandboxUnsafeStopError" });
      expect(emulator.computers.get(computer.id)!.state).toBe("suspended");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["exit", "rejection"])(
    "retries input cleanup after one transient %s",
    async (failure) => {
      const { emulator, provider, computer } = await started();
      emulator.writeError = new Error("partial transfer");
      let attempts = 0;
      emulator.fails = (command) => {
        if (!command.startsWith("rm -f -- '/tmp/rakazo-page-input-")) return false;
        attempts++;
        if (attempts !== 1) return false;
        if (failure === "rejection") throw new Error("temporary transport failure");
        return true;
      };
      await expect(provider.pageBrowser!(computer, fill, ctx)).rejects.toThrow(
        "Could not transfer browser input",
      );
      expect(attempts).toBe(2);
      expect(pageFiles(emulator, computer.id)).toEqual([]);
    },
  );

  it("passes cancellation to the input transfer and removes a partial write", async () => {
    const { emulator, provider, computer } = await started();
    const controller = new AbortController();
    emulator.onWrite = (_path, _data, signal) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      signal!.throwIfAborted();
    };
    await expect(
      provider.pageBrowser!(computer, fill, { ...ctx, signal: controller.signal }),
    ).rejects.toThrow("Could not transfer browser input");
    expect(pageFiles(emulator, computer.id)).toEqual([]);
  });

  it("preserves a computer lost during page input transfer", async () => {
    const { emulator, provider, computer } = await started();
    emulator.onWrite = () => {
      emulator.computers.delete(computer.id);
    };
    const failure = await provider.pageBrowser!(computer, fill, ctx).catch(
      (error: unknown) => error,
    );
    expect(isSandboxGoneError(failure)).toBe(true);
  });

  it("passes a page request on stdin from a private file, never on a command line", async () => {
    const { emulator, provider, computer } = await started();
    const received: unknown[] = [];
    emulator.pageBrowser = (request) => {
      received.push(request);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }) };
    };
    await expect(provider.pageBrowser!(computer, fill, ctx)).resolves.toEqual({ ok: true });
    expect(received).toEqual([fill]);
    expect(emulator.commands.every((command) => !command.includes("fake-vault-password"))).toBe(
      true,
    );
    const write = emulator.requests.find((name) =>
      name.startsWith("write /tmp/rakazo-page-input-"),
    );
    const folder = write!.slice("write ".length, write!.lastIndexOf("/"));
    expect(emulator.commands).toContainEqual(`mkdir -m 700 -- '${folder}'`);
    expect(pageFiles(emulator, computer.id)).toEqual([]);
  });

  it("reports a page request it could not send without running it, and cleans up", async () => {
    const { emulator, provider, computer } = await started();
    emulator.pageBrowser = () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true }) });
    emulator.writeError = new Error("fake-vault-password");
    await expect(provider.pageBrowser!(computer, fill, ctx)).rejects.toThrow(
      "Could not transfer browser input",
    );
    expect(emulator.commands.some((command) => command.includes("exec 0<"))).toBe(false);
    expect(emulator.commands.at(-1)).toMatch(/^rm -f -- '\/tmp\/rakazo-page-input-/);
  });

  it("falls back to the desktop tools when the helper is missing", async () => {
    const { emulator, provider, computer } = await started();
    await expect(provider.pageBrowser!(computer, { command: "snapshot" }, ctx)).rejects.toThrow(
      "Page browser unavailable or interrupted",
    );
    expect(pageFiles(emulator, computer.id)).toEqual([]);
  });

  describe("a computer created by a start that then fails", () => {
    const unpublished = new Error("gateway refused");
    /** The computer is created, and publishing its gateway fails. */
    function start(emulator: InstaboxEmulator, records?: MachineRecords) {
      const create = emulator.create.bind(emulator);
      vi.spyOn(emulator, "create").mockImplementation(async (...args) => {
        const machine = await create(...args);
        machine.ports.publish = async () => {
          throw unpublished;
        };
        return machine;
      });
      const instabox = emulatedInstabox(emulator, records).provider();
      return settleMachineCleanup(() => instabox.provision(request, ctx));
    }

    it("is deleted, trying a failed delete again", async () => {
      const emulator = new InstaboxEmulator();
      const kill = emulator.kill.bind(emulator);
      vi.spyOn(emulator, "kill")
        .mockRejectedValueOnce(new Error("connection reset"))
        .mockImplementation(kill);

      const { error, left } = await start(emulator);

      expect(error).toBe(unpublished);
      expect(emulator.computers.size).toBe(0);
      expect(left).toEqual([]);
    });

    it("is reported when it cannot be deleted, and the start's own error stands", async () => {
      const emulator = new InstaboxEmulator();
      const kill = vi.spyOn(emulator, "kill").mockRejectedValue(new Error("connection reset"));

      const { error, left } = await start(emulator);

      expect(error).toBe(unpublished);
      expect(kill).toHaveBeenCalledTimes(4);
      // Each delete may take what its try has left of the cleanup's time, never instabox's default.
      expect(kill).toHaveBeenNthCalledWith(1, "m_test1", 10_000);
      expect(left).toEqual([{ provider: "instabox", machineId: "m_test1" }]);
    });

    it("is handed to the records when it cannot be deleted, and dropped from them when it can", async () => {
      const kept = new InstaboxEmulator();
      vi.spyOn(kept, "kill").mockRejectedValue(new Error("connection reset"));
      const left = new MachineRecords();
      const deleted = new MachineRecords();

      await start(kept, left);
      await start(new InstaboxEmulator(), deleted);

      expect([...left.due.values()].map((entry) => entry.machine)).toEqual([
        { provider: "instabox", machineId: "m_test1", homeKey: "bot" },
      ]);
      expect(deleted.due.size).toBe(0);
    });
  });

  it("records a new computer for its bot before publishing its gateway", async () => {
    const emulator = new InstaboxEmulator();
    const records = new MachineRecords();
    let whenPublishing: ReturnType<MachineRecords["dueIn"]> | undefined;
    const create = emulator.create.bind(emulator);
    vi.spyOn(emulator, "create").mockImplementation(async (...args) => {
      const machine = await create(...args);
      const publish = machine.ports.publish.bind(machine.ports);
      machine.ports.publish = async (...ports) => {
        whenPublishing ??= records.dueIn();
        return publish(...ports);
      };
      return machine;
    });

    const computer = await emulatedInstabox(emulator, records).provider().provision(request, ctx);

    expect(whenPublishing).toMatchObject([
      { provider: "instabox", machineId: computer.providerRef, homeKey: "bot" },
    ]);
    expect(whenPublishing?.[0]?.dueInMs).toBeGreaterThan(15 * 60_000);
  });

  it("deletes a computer from its id alone, and counts one already gone as deleted", async () => {
    const emulator = new InstaboxEmulator();
    const instabox = emulatedInstabox(emulator).provider();
    const computer = await instabox.provision(request, ctx);
    const machine = { provider: "instabox", machineId: computer.providerRef };
    const signal = AbortSignal.timeout(5_000);

    await instabox.deleteMachine(machine, signal);

    expect(emulator.computers.size).toBe(0);
    await expect(instabox.deleteMachine(machine, signal)).resolves.toBeUndefined();
  });
});
