import { SandboxProviderAccountError, SandboxRateLimitError } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { isSandboxUnsafeStopError } from "../../../computers/sandbox/sandbox-errors.js";
import { PcplaceApi } from "./pcplace-api.js";
import { emulatedPcplace, PcplaceEmulator } from "./pcplace-sandbox.test-support.js";

const ctx = {
  operationId: "test",
  traceId: "test",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};
const request = { botId: "bot", homePath: "/unused" };

async function started(emulator = new PcplaceEmulator()) {
  const { provider } = emulatedPcplace(emulator);
  const computer = await provider.provision(request, ctx);
  await provider.prepare(computer, ctx);
  return { emulator, provider, computer };
}

async function output(
  provider: Awaited<ReturnType<typeof started>>["provider"],
  computer: Awaited<ReturnType<typeof started>>["computer"],
  argv: string[],
  context: typeof ctx = ctx,
) {
  let stdout = "";
  let code: number | undefined;
  for await (const event of provider.execute(computer, { argv }, context)) {
    if (event.type === "stdout") stdout += event.data;
    if (event.type === "exit") code = event.code;
  }
  return { stdout, code };
}

describe("PC Place computer backend", () => {
  it("makes a PC at the plan's memory size and reports that size", async () => {
    const emulator = new PcplaceEmulator();
    emulator.creatingReads = 2;
    const { provider } = emulatedPcplace(emulator);
    const computer = await provider.provision({ ...request, size: "xlarge" }, ctx);
    expect(emulator.pcs.get(computer.providerRef)!.size).toBe("32gb");
    expect(computer).toMatchObject({ kind: "pcplace", fresh: true, size: "xlarge" });
  });

  it("deletes a PC that could not be made", async () => {
    const emulator = new PcplaceEmulator();
    emulator.failsToStart = true;
    const { provider } = emulatedPcplace(emulator);
    await expect(provider.provision(request, ctx)).rejects.toThrow(/could not make/);
    expect(emulator.pcs.size).toBe(0);
  });

  it("keeps a command's environment out of its command line", async () => {
    const { emulator, provider, computer } = await started();
    const events = [];
    for await (const event of provider.execute(
      computer,
      { argv: ["printenv", "FAKE_SECRET"], env: { FAKE_SECRET: "fake-value" } },
      ctx,
    ))
      events.push(event);
    expect(events).toEqual([
      { type: "stdout", data: "fake-value\n" },
      { type: "exit", code: 0 },
    ]);
    expect(emulator.commands.join("\n")).not.toContain("fake-value");
    expect(emulator.scripts.at(-1)).toContain("export FAKE_SECRET='fake-value'");
  });

  it("waits for a command that outlives one exec call", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("slow-step");
    const running = output(provider, computer, ["echo", "slow-step"]);
    await expect.poll(() => emulator.running().length).toBe(1);
    const [job] = emulator.running();
    emulator.finish(job!, { exitCode: 0, stdout: "slow-step done\n", stderr: "" });
    await expect(running).resolves.toEqual({ stdout: "slow-step done\n", code: 0 });
  });

  it("kills a command's processes when the caller aborts it", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("forever");
    const abort = new AbortController();
    const running = output(provider, computer, ["echo", "forever"], {
      ...ctx,
      signal: abort.signal,
    });
    await expect.poll(() => emulator.running().length).toBe(1);
    const [job] = emulator.running();
    abort.abort();
    await expect(running).resolves.toMatchObject({ code: 130 });
    expect(emulator.killed).toEqual([job]);
  });

  it("pauses the PC when an aborted command cannot be killed", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("unkillable");
    emulator.killWorks = false;
    const abort = new AbortController();
    const running = output(provider, computer, ["echo", "unkillable"], {
      ...ctx,
      signal: abort.signal,
    });
    await expect.poll(() => emulator.running().length).toBe(1);
    abort.abort();
    const error = await running.then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(isSandboxUnsafeStopError(error)).toBe(true);
    expect(emulator.pcs.get(computer.providerRef)!.state).toBe("paused");
  });

  it("reads a file larger than one exec reply in parts", async () => {
    const { emulator, provider, computer } = await started();
    const content = new Uint8Array(2_000_000).map((_, index) => index % 251);
    await provider.writeFile(computer, { path: "big.bin", content }, ctx);
    expect(emulator.requests.filter((line) => line.endsWith("/files"))).toHaveLength(1);
    const read = await provider.readFile(computer, "big.bin", ctx);
    expect(Buffer.from(read).equals(content)).toBe(true);
    expect(emulator.commands.filter((command) => command.startsWith("tail -c +"))).toHaveLength(2);
  });

  it("serves each screen on the PC's public HTTPS port address", async () => {
    const { provider, computer } = await started();
    const screen = await provider.connectScreen(computer, { view: "stream" }, ctx);
    expect(new URL(screen.url!).host).toBe(`6100-${computer.providerRef}.on.pc.place`);
  });

  it("pauses on stop and resumes the same PC, waiting for its VM agent", async () => {
    const { emulator, provider, computer } = await started();
    await provider.stop(computer, ctx);
    expect(emulator.pcs.get(computer.providerRef)!.state).toBe("paused");
    emulator.agentStartingExecs = 1;
    const again = await provider.provision(
      { ...request, providerRef: computer.providerRef, providerKind: "pcplace" },
      ctx,
    );
    expect(again).toMatchObject({ providerRef: computer.providerRef, fresh: false });
    expect(emulator.requests).toContain(`POST /v1/pcs/${computer.providerRef}/start`);
    expect(await output(provider, again, ["echo", "back"])).toEqual({ stdout: "back\n", code: 0 });
  });

  it("replaces a PC the account no longer has", async () => {
    const { emulator, provider, computer } = await started();
    emulator.pcs.delete(computer.providerRef);
    const replaced = await provider.provision(
      { ...request, providerRef: computer.providerRef, providerKind: "pcplace" },
      ctx,
    );
    expect(replaced.fresh).toBe(true);
    expect(replaced.providerRef).not.toBe(computer.providerRef);
  });

  it("reports a refused token as the operator's account problem", async () => {
    const emulator = new PcplaceEmulator();
    await expect(new PcplaceApi("wrong-token", emulator.fetch).get("any")).rejects.toBeInstanceOf(
      SandboxProviderAccountError,
    );
  });

  it("reports the account's computer limit so a later start can try again", async () => {
    const api = new PcplaceApi("test-pcplace", async () =>
      Response.json({ error: "that would pass your account's limit" }, { status: 429 }),
    );
    await expect(api.create("rakazo-test", "8gb")).rejects.toBeInstanceOf(SandboxRateLimitError);
  });
});
