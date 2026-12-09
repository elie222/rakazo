import {
  SandboxFileTooLargeError,
  SandboxProviderAccountError,
  SandboxRateLimitError,
  SandboxSizeUnavailableError,
} from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it } from "vitest";
import { SandboxUnsafeStopError } from "../../../computers/sandbox/sandbox-errors.js";
import { SANDBOXPLEASE_NO_SCREEN, SANDBOXPLEASE_TEMPLATE } from "./sandboxplease-sandbox.js";
import {
  emulatedSandboxPlease,
  SandboxPleaseEmulator,
  SandboxPleaseTestError,
} from "./sandboxplease-sandbox.test-support.js";

const ctx = {
  operationId: "test",
  traceId: "test",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};
const request = { botId: "bot", homePath: "/unused" };

async function started(emulator = new SandboxPleaseEmulator(), sandbox?: string) {
  const provider = emulatedSandboxPlease(emulator, { sandbox }).provider();
  const computer = await provider.provision(request, ctx);
  await provider.prepare(computer, ctx);
  return { emulator, provider, computer };
}

async function run(
  { provider, computer }: Awaited<ReturnType<typeof started>>,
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

describe("SandboxPlease computer backend", () => {
  it("starts a headless computer on the routed provider that can pause", async () => {
    const { emulator, provider, computer } = await started(undefined, "e2b");
    expect(provider.describe().capabilities).toMatchObject({ graphical: false, takeover: false });
    expect(computer).toMatchObject({ kind: "sandboxplease", fresh: true, size: "standard" });
    expect(emulator.sandboxes.get(computer.id)!.params).toEqual({
      sandbox: "e2b",
      size: "standard",
      template: SANDBOXPLEASE_TEMPLATE,
      timeout: 3_600,
      provider: { require: ["pause"], allow_fallbacks: false },
    });
    await provider.writeFile(
      computer,
      { path: "notes.txt", content: new TextEncoder().encode("hi") },
      ctx,
    );
    expect(new TextDecoder().decode(await provider.readFile(computer, "notes.txt", ctx))).toBe(
      "hi",
    );
    await expect(provider.connectScreen()).rejects.toMatchObject({
      kind: "BAD_REQUEST",
      message: SANDBOXPLEASE_NO_SCREEN,
    });
    await expect(provider.observe()).rejects.toBeInstanceOf(ClientError);
  });

  it("stops an aborted command on the computer", async () => {
    const setup = await started();
    setup.emulator.hangs = (command) => command.includes("sleep");
    const controller = new AbortController();
    const events = run(setup, 60_000, { ...ctx, signal: controller.signal });
    await expect.poll(() => setup.emulator.sandboxes.get(setup.computer.id)!.running.size).toBe(1);
    controller.abort();
    expect(await events).toEqual([
      { type: "stderr", data: "command aborted\n" },
      { type: "exit", code: 130 },
    ]);
    expect(setup.emulator.requests.filter((name) => name.startsWith("exec"))).toHaveLength(3);
  });

  it("never starts an aborted command whose start was still queued", async () => {
    const setup = await started();
    setup.emulator.hangs = (command) => command.includes("sleep");
    const held = deferred();
    setup.emulator.held = held.promise;
    const controller = new AbortController();
    const events = run(setup, 60_000, { ...ctx, signal: controller.signal });
    const execs = () => setup.emulator.requests.filter((name) => name.startsWith("exec")).length;
    await expect.poll(execs).toBe(2);
    controller.abort();
    expect(await events).toEqual([
      { type: "stderr", data: "command aborted\n" },
      { type: "exit", code: 130 },
    ]);
    held.resolve();
    await expect.poll(() => setup.emulator.sandboxes.get(setup.computer.id)!.claimed.size).toBe(1);
    expect(setup.emulator.started.filter((command) => command.includes("sleep"))).toEqual([]);
  });

  it("pauses the computer when an aborted command does not stop", async () => {
    const setup = await started();
    setup.emulator.hangs = (command) => command.includes("sleep");
    setup.emulator.ignoresTerm = true;
    const controller = new AbortController();
    const events = run(setup, 3_000, { ...ctx, signal: controller.signal });
    await expect.poll(() => setup.emulator.sandboxes.get(setup.computer.id)!.running.size).toBe(1);
    controller.abort();
    await expect(events).rejects.toBeInstanceOf(SandboxUnsafeStopError);
    expect(setup.emulator.sandboxes.get(setup.computer.id)!.status).toBe("paused");
  });

  it("does not report a file transfer aborted mid-way as done", async () => {
    const setup = await started();
    const content = new TextEncoder().encode("echo hi");
    await setup.provider.writeFile(setup.computer, { path: "notes.txt", content }, ctx);
    const aborting = async (transfer: (context: typeof ctx) => Promise<unknown>) => {
      const held = deferred();
      setup.emulator.held = held.promise;
      const controller = new AbortController();
      const before = setup.emulator.requests.length;
      const result = transfer({ ...ctx, signal: controller.signal });
      await expect.poll(() => setup.emulator.requests.length).toBeGreaterThan(before);
      controller.abort();
      held.resolve();
      await expect(result).rejects.toThrow();
    };
    await aborting((context) =>
      setup.provider.writeFile(
        setup.computer,
        { path: "run.sh", content, executable: true },
        context,
      ),
    );
    expect(setup.emulator.started.some((command) => command.startsWith("chmod"))).toBe(false);
    await aborting((context) => setup.provider.readFile(setup.computer, "notes.txt", context));
  });

  it("reads no more than the size limit when the file grows after its size was checked", async () => {
    const setup = await started();
    const path = "/home/user/rakazo-home/log.txt";
    await setup.provider.writeFile(
      setup.computer,
      { path: "log.txt", content: new TextEncoder().encode("small") },
      ctx,
    );
    let sent = 0;
    setup.emulator.onStart = (command, files) => {
      if (!command.startsWith("set -o pipefail; head")) return;
      files.set(path, new Uint8Array(1_000_000));
      sent = Number(command.match(/head -c (\d+)/)![1]);
    };
    await expect(
      setup.provider.readFile(setup.computer, "log.txt", ctx, { maxBytes: 10 }),
    ).rejects.toBeInstanceOf(SandboxFileTooLargeError);
    expect(sent).toBe(11);
    expect(setup.emulator.requests).not.toContain(`read ${path}`);

    setup.emulator.onStart = () => {};
    await setup.provider.writeFile(
      setup.computer,
      { path: "log.txt", content: new Uint8Array([0, 255, 10]) },
      ctx,
    );
    expect(await setup.provider.readFile(setup.computer, "log.txt", ctx, { maxBytes: 3 })).toEqual(
      new Uint8Array([0, 255, 10]),
    );
  });

  it("reports a command past its deadline as a timeout", async () => {
    const setup = await started();
    setup.emulator.hangs = (command) => command.includes("sleep");
    expect(await run(setup, 1_000)).toEqual([
      { type: "stderr", data: "command timed out after 1000 ms\n" },
      { type: "exit", code: 124 },
    ]);
  });

  it("resumes a stopped computer and replaces one SandboxPlease ended", async () => {
    const { emulator, provider, computer } = await started();
    await provider.stop(computer, ctx);
    expect(emulator.sandboxes.get(computer.id)!.status).toBe("paused");
    const again = { ...request, providerRef: computer.id, providerKind: "sandboxplease" };
    expect(await provider.provision(again, ctx)).toMatchObject({ id: computer.id, fresh: false });
    expect(emulator.sandboxes.get(computer.id)!.status).toBe("running");

    await provider.destroy(computer, ctx);
    const replaced = await provider.provision(again, ctx);
    expect(replaced).toMatchObject({ fresh: true });
    expect(replaced.id).not.toBe(computer.id);
  });

  it("reports sizes, rate limits and account refusals in the shared errors", async () => {
    const emulator = new SandboxPleaseEmulator();
    emulator.unavailableSizes.add("xlarge");
    const provider = emulatedSandboxPlease(emulator).provider();
    await expect(provider.provision({ ...request, size: "xlarge" }, ctx)).rejects.toBeInstanceOf(
      SandboxSizeUnavailableError,
    );
    emulator.failure = new SandboxPleaseTestError(429, "rate_limited", 2);
    await expect(provider.provision(request, ctx)).rejects.toMatchObject({
      constructor: SandboxRateLimitError,
      retryAfterMs: 2_000,
    });
    emulator.failure = new SandboxPleaseTestError(402, "insufficient_credits");
    await expect(provider.provision(request, ctx)).rejects.toBeInstanceOf(
      SandboxProviderAccountError,
    );
  });
});
