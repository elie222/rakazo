import type { AdapterContext, ProcessEvent } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { isSandboxGoneError } from "../../../computers/sandbox/sandbox-errors.js";
import { emulatedFloo } from "./floo-sandbox.test-support.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

async function drain(events: AsyncIterable<ProcessEvent>) {
  const seen: ProcessEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
}

describe("floo computers", () => {
  it("creates a persistent sandbox tagged with its bot and keeps the reference", async () => {
    const floo = emulatedFloo();
    const computer = await floo.provider.provision({ botId: "bot-a", homePath: "/h" }, context);
    expect(computer).toMatchObject({ kind: "floo", providerRef: "sb-1", fresh: true });
    expect(floo.sdk.create).toHaveBeenCalledWith(
      expect.objectContaining({ cpu: 2, memoryMiB: 2048, tags: { "rakazo-bot-id": "bot-a" } }),
    );
  });

  it("resumes the bot's kept sandbox instead of creating another", async () => {
    const floo = emulatedFloo();
    const first = await floo.provider.provision({ botId: "bot-a", homePath: "/h" }, context);
    await floo.provider.stop(first, context);
    expect(floo.sandboxes.get("sb-1")!.paused).toBe(true);

    const again = await floo.provider.provision(
      { botId: "bot-a", homePath: "/h", providerKind: "floo", providerRef: "sb-1" },
      context,
    );
    expect(again).toMatchObject({ providerRef: "sb-1", fresh: false });
    expect(floo.sandboxes.get("sb-1")!.paused).toBe(false);
    expect(floo.sdk.create).toHaveBeenCalledTimes(1);
  });

  it("replaces a sandbox that finished, as one past floo's day-long lifetime has", async () => {
    const floo = emulatedFloo();
    const first = await floo.provider.provision({ botId: "bot-a", homePath: "/h" }, context);
    floo.sandboxes.get("sb-1")!.exitCode = 124;
    const replaced = await floo.provider.provision(
      { botId: "bot-a", homePath: "/h", providerKind: "floo", providerRef: first.providerRef },
      context,
    );
    expect(replaced).toMatchObject({ providerRef: "sb-2", fresh: true });
  });

  it("refuses another bot's sandbox", async () => {
    const floo = emulatedFloo();
    await floo.provider.provision({ botId: "bot-a", homePath: "/h" }, context);
    await expect(
      floo.provider.provision(
        { botId: "bot-b", homePath: "/h", providerKind: "floo", providerRef: "sb-1" },
        context,
      ),
    ).rejects.toThrow(/belongs to another bot/);
  });

  it("reports a command on a sandbox floo no longer has as a gone computer", async () => {
    const floo = emulatedFloo();
    const computer = await floo.provider.provision({ botId: "bot-a", homePath: "/h" }, context);
    floo.sandboxes.get("sb-1")!.exitCode = 137;
    const failure = await drain(
      floo.provider.execute(computer, { argv: ["echo", "hi"], cwd: "" }, context),
    ).catch((error: unknown) => error);
    expect(isSandboxGoneError(failure)).toBe(true);
  });

  it("serves screens through the sandbox's tunnel to the desktop gateway", async () => {
    const floo = emulatedFloo();
    const computer = await floo.provider.provision({ botId: "bot-a", homePath: "/h" }, context);
    const screen = await floo.provider.connectScreen(
      computer,
      { view: "stream", interactive: false },
      { ...context, botId: "bot-a" },
    );
    const url = new URL(screen.url!);
    expect(url.origin).toBe("https://sb-1.tunnel.test");
    expect(url.pathname).toBe("/embed.html");
  });

  it("starts the desktop with the first screen call, not with the computer", async () => {
    const floo = emulatedFloo();
    const run = floo.shell.run;
    let started = 0;
    floo.shell.run = vi.fn((command: string[], input?: Buffer) => {
      const script = command.at(-1) ?? "";
      if (script.includes("/dev/tcp/127.0.0.1/6080")) return { code: started ? 0 : 1 };
      if (script.includes("rakazo-computer")) {
        started += 1;
        return {};
      }
      return run(command, input);
    });
    const computer = await floo.provider.provision({ botId: "bot-a", homePath: "/h" }, context);
    await floo.provider.prepare(computer, context);
    await drain(floo.provider.execute(computer, { argv: ["echo", "hi"], cwd: "" }, context));
    await floo.provider.setScreenControl(computer, false, context);
    expect(started).toBe(0);

    await Promise.all([
      floo.provider.connectScreen(
        computer,
        { view: "stream", interactive: false },
        { ...context, botId: "bot-a" },
      ),
      floo.provider.connectScreen(
        computer,
        { view: "stream", interactive: false },
        { ...context, botId: "bot-a" },
      ),
    ]);
    expect(started).toBe(1);
  });

  it("fails a create whose computer cannot run a command, and ends its sandbox", async () => {
    const broken = emulatedFloo();
    broken.shell.run = vi.fn(() => ({ code: 1 }));
    await expect(
      broken.provider.provision({ botId: "bot-a", homePath: "/h" }, context),
    ).rejects.toThrow();
    expect(broken.sandboxes.get("sb-1")!.exitCode).toBe(137);
  });

  it("asks floo for a short keep warm unless one is set", async () => {
    const floo = emulatedFloo();
    await floo.provider.provision({ botId: "bot-a", homePath: "/h" }, context);
    expect(floo.sdk.create).toHaveBeenCalledWith(expect.objectContaining({ keepWarmSeconds: 5 }));
    const slow = emulatedFloo({ keepWarmSeconds: 30 });
    await slow.provider.provision({ botId: "bot-a", homePath: "/h" }, context);
    expect(slow.sdk.create).toHaveBeenCalledWith(expect.objectContaining({ keepWarmSeconds: 30 }));
  });
});
