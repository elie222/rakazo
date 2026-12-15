import { describe, expect, it } from "vitest";
import {
  isSandboxGoneError,
  SandboxPausedError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { MachineRecords } from "../../../computers/sandbox/sandbox-test-support.js";
import { zipboxBoxName } from "./zipbox-sandbox.js";
import { emulatedZipbox, ZipboxEmulator } from "./zipbox-sandbox.test-support.js";

const ctx = {
  operationId: "test",
  traceId: "test",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};
const request = { botId: "bot", homePath: "/unused" };

async function started(emulator = new ZipboxEmulator()) {
  const { provider } = emulatedZipbox(emulator);
  const zipbox = provider();
  const computer = await zipbox.provision(request, ctx);
  await zipbox.prepare(computer, ctx);
  return { emulator, provider: zipbox, computer };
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

describe("Zipbox computer backend", () => {
  it("starts a desktop on a box named for its bot, with its gateway published", async () => {
    const { emulator, provider, computer } = await started();
    expect(provider.describe()).toMatchObject({ id: "zipbox", capabilities: { graphical: true } });
    expect(computer).toMatchObject({ kind: "zipbox", fresh: true, size: "standard" });
    const box = emulator.boxes.get(computer.id)!;
    expect(box).toMatchObject({ name: zipboxBoxName("bot"), tier: "m" });
    expect(box.published).toEqual(new Set([6100]));
    expect(emulator.commands[0]).toBe("mkdir -p /home/user");
    const screen = await provider.connectScreen(computer, { view: "stream" }, ctx);
    expect(new URL(screen.url!).host).toBe(`p6100--${box.name}.zbox.test`);
  });

  it("gives each bot one box name for good, and each plan size its tier", async () => {
    const { emulator, provider, computer } = await started();
    await provider.destroy(computer, ctx);
    const again = await provider.provision({ ...request, size: "large" }, ctx);
    expect(again.id).not.toBe(computer.id);
    expect(emulator.boxes.get(again.id)).toMatchObject({ name: zipboxBoxName("bot"), tier: "l" });
    const other = await provider.provision({ ...request, botId: "other" }, ctx);
    expect(emulator.boxes.get(other.id)!.name).toBe(zipboxBoxName("other"));
    expect(zipboxBoxName("bot")).toMatch(/^[a-z](?:[a-z0-9-]{0,53}[a-z0-9])?$/);
  });

  it("pauses on stop, resumes on the next start, and deletes on destroy", async () => {
    const { emulator, provider, computer } = await started();
    await provider.stop(computer, ctx);
    expect(emulator.boxes.get(computer.id)!.status).toBe("paused");
    expect(await provider.isRunning(computer, ctx)).toBe(false);
    await provider.stop(computer, ctx);
    const resumed = await provider.provision(
      { ...request, providerRef: computer.id, providerKind: "zipbox" },
      ctx,
    );
    expect(resumed).toMatchObject({ id: computer.id, fresh: false });
    expect(emulator.boxes.get(computer.id)!.status).toBe("running");
    await provider.destroy(computer, ctx);
    expect(emulator.boxes.has(computer.id)).toBe(false);
    await expect(provider.destroy(computer, ctx)).resolves.toBeUndefined();
    await expect(provider.stop(computer, ctx)).resolves.toBeUndefined();
  });

  it("counts a box as stopped only once its pause has landed", async () => {
    const { emulator, provider, computer } = await started();
    const box = emulator.boxes.get(computer.id)!;
    box.status = "stopping";
    expect(await provider.isStopped(computer, ctx)).toBe(false);
    await provider.stop(computer, ctx);
    expect(box.status).toBe("paused");
    expect(await provider.isStopped(computer, ctx)).toBe(true);
  });

  it("leaves a paused box paused until an explicit start resumes it", async () => {
    const { emulator, computer } = await started();
    emulator.boxes.get(computer.id)!.status = "paused";
    const elsewhere = emulatedZipbox(emulator).provider();
    await expect(elsewhere.connectScreen(computer, { view: "stream" }, ctx)).rejects.toBeInstanceOf(
      SandboxPausedError,
    );
    expect(await elsewhere.isStopped(computer, ctx)).toBe(true);
  });

  it("replaces a deleted box, but not one missing a file", async () => {
    const { emulator, provider, computer } = await started();
    await expect(provider.readFile(computer, "missing.txt", ctx)).rejects.toSatisfy(
      (error) => !isSandboxGoneError(error),
    );
    emulator.boxes.delete(computer.id);
    await expect(provider.isRunning(computer, ctx)).resolves.toBe(false);
    const replaced = await provider.provision(
      { ...request, providerRef: computer.id, providerKind: "zipbox" },
      ctx,
    );
    expect(replaced).toMatchObject({ fresh: true });
    expect(replaced.id).not.toBe(computer.id);
  });

  it("reports a rate limit as one", async () => {
    const emulator = new ZipboxEmulator();
    emulator.rateLimited = 1;
    await expect(emulatedZipbox(emulator).provider().provision(request, ctx)).rejects.toMatchObject(
      { name: "SandboxRateLimitError" },
    );
  });

  it("pauses a box whose setup failed and records it, never deleting a box another start may use", async () => {
    const emulator = new ZipboxEmulator();
    const records = new MachineRecords();
    emulator.fails = (command) => command === "mkdir -p /home/user";
    await expect(
      emulatedZipbox(emulator, records).provider().provision(request, ctx),
    ).rejects.toThrow("permission denied");
    const [id, box] = [...emulator.boxes][0]!;
    expect(box.status).toBe("paused");
    expect([...records.due.keys()]).toEqual([id]);
    emulator.fails = () => false;
    const next = await emulatedZipbox(emulator, records).provider().provision(request, ctx);
    expect(next.id).toBe(id);
  });

  it("fails a command whose output is too large to hold, rather than cutting it", async () => {
    const { emulator, provider, computer } = await started();
    const mebibyte = "x".repeat(1024 * 1024);
    emulator.prints = (command) =>
      command.includes("verbose") ? Array.from({ length: 33 }, () => mebibyte) : [];
    const events = async () => {
      for await (const _ of provider.execute(computer, { argv: ["echo", "verbose"] }, ctx));
    };
    await expect(events()).rejects.toThrow("output is larger than");
  });

  it("writes a file larger than one transfer in parts, leaving its neighbors alone", async () => {
    const emulator = new ZipboxEmulator();
    emulator.maxWriteBytes = 4;
    const { provider, computer } = await started(emulator);
    const content = new TextEncoder().encode("ten bytes!");
    const { files } = emulator.boxes.get(computer.id)!;
    const neighbor = "/home/user/rakazo-home/big/file.bin.rakazo-part-0";
    files.set(neighbor, { content: new Uint8Array([1]), mode: 0o644 });
    await provider.writeFile(computer, { path: "big/file.bin", content }, ctx);
    expect(await provider.readFile(computer, "big/file.bin", ctx)).toEqual(content);
    expect(files.get(neighbor)!.content).toEqual(new Uint8Array([1]));
    expect([...files.keys()].some((path) => path.includes("rakazo-upload"))).toBe(false);
  });

  it("removes the staged parts of a large write that failed", async () => {
    const emulator = new ZipboxEmulator();
    emulator.maxWriteBytes = 4;
    emulator.writeFails = (path) => path.endsWith(".1");
    const { provider, computer } = await started(emulator);
    const content = new TextEncoder().encode("ten bytes!");
    await expect(provider.writeFile(computer, { path: "big.bin", content }, ctx)).rejects.toThrow(
      "connection reset",
    );
    const { files } = emulator.boxes.get(computer.id)!;
    expect([...files.keys()].some((path) => path.includes("rakazo-upload"))).toBe(false);
  });

  it("ends a command at its deadline with exit 124, keeping what it printed", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("infinity");
    emulator.prints = (command) => (command.includes("infinity") ? ["progress\n"] : []);
    const events = await run(provider, computer, 50);
    expect(events).toContainEqual({ type: "stdout", data: "progress\n" });
    expect(events.at(-1)).toEqual({ type: "exit", code: 124 });
    expect(emulator.boxes.get(computer.id)!.status).toBe("running");
  });

  it("kills a cancelled command by id, keeping what it printed", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("infinity");
    emulator.prints = (command) => (command.includes("infinity") ? ["progress\n"] : []);
    const controller = new AbortController();
    const finished = run(provider, computer, 60_000, { ...ctx, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const events = await finished;
    expect(events).toContainEqual({ type: "stdout", data: "progress\n" });
    expect(events.at(-1)).toEqual({ type: "exit", code: 130 });
    expect(emulator.killed).toHaveLength(1);
    expect(emulator.requests.some((entry) => entry.startsWith("pause "))).toBe(false);
  });

  it("pauses the box when a cancelled command's kill fails", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("infinity");
    emulator.killError = new Error("connection reset");
    const controller = new AbortController();
    const finished = run(provider, computer, 60_000, { ...ctx, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await expect(finished).rejects.toMatchObject({ name: "SandboxUnsafeStopError" });
    const fenceAt = emulator.requests.indexOf(`fence ${computer.id}`);
    expect(fenceAt).toBeGreaterThanOrEqual(0);
    expect(emulator.requests.indexOf(`pause ${computer.id}`)).toBeGreaterThan(fenceAt);
    expect(emulator.boxes.get(computer.id)!.status).toBe("paused");
  });
});
