import { SandboxRateLimitError, SandboxSizeUnavailableError } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { DigitalOceanApi } from "./digitalocean-api.js";
import { DigitalOceanEmulator, emulatedDigitalOcean } from "./digitalocean-sandbox.test-support.js";

const ctx = {
  operationId: "test",
  traceId: "test",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};
const request = { botId: "bot", homePath: "/unused" };

async function started(emulator = new DigitalOceanEmulator()) {
  const { provider } = emulatedDigitalOcean(emulator);
  const computer = await provider.provision(request, ctx);
  await provider.prepare(computer, ctx);
  return { emulator, provider, computer };
}

describe("DigitalOcean computer backend", () => {
  it("starts every computer of one size from one shared environment config", async () => {
    const emulator = new DigitalOceanEmulator();
    emulator.provisioningReads = 1;
    const first = await started(emulator);
    await first.provider.provision({ ...request, botId: "other" }, ctx);
    expect(emulator.configs.size).toBe(1);
    expect([...emulator.configs.values()][0]!.manifest).toMatch(
      /^harness: none$\n?[\s\S]*^size: mars-4vcpu-8gb$/m,
    );
    expect(emulator.sessions.size).toBe(2);
  });

  it("starts a smaller computer when the account's tier refuses the standard size", async () => {
    const emulator = new DigitalOceanEmulator();
    emulator.tierRefusedSizes.add("mars-4vcpu-8gb");
    await started(emulator);
    const manifests = [...emulator.configs.values()].map((config) => config.manifest);
    expect(manifests.at(-1)).toMatch(/^size: mars-2vcpu-4gb$/m);
    expect(emulator.sessions.size).toBe(1);
  });

  it("reports the large size as unavailable, since DigitalOcean has none", async () => {
    const { provider } = emulatedDigitalOcean();
    await expect(provider.provision({ ...request, size: "large" }, ctx)).rejects.toBeInstanceOf(
      SandboxSizeUnavailableError,
    );
  });

  it("keeps starting a new computer through a throttled status read", async () => {
    const emulator = new DigitalOceanEmulator();
    let throttled = 0;
    emulator.rateLimits = (request) => /^GET \/sessions\//.test(request) && throttled++ === 0;
    const { provider } = emulatedDigitalOcean(emulator);
    const computer = await provider.provision(request, ctx);
    expect(emulator.sessions.has(computer.providerRef)).toBe(true);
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
    const exec = emulator.execs.at(-1)!;
    expect(exec.argv.join(" ")).not.toContain("fake-value");
    expect(exec.stdin).toContain("FAKE_SECRET='fake-value'");
  });

  it("sends a large file in chunks and unpacks it once", async () => {
    const { emulator, provider, computer } = await started();
    const content = new Uint8Array(1_300_000).map((_, index) => index % 251);
    await provider.writeFile(computer, { path: "big.bin", content }, ctx);
    const uploads = emulator.execs.filter((exec) => exec.argv[0] === "sh");
    expect(uploads).toHaveLength(3);
    expect(Buffer.from(await provider.readFile(computer, "big.bin", ctx)).equals(content)).toBe(
      true,
    );
    const session = emulator.sessions.get(computer.providerRef)!;
    expect([...session.files.keys()].some((path) => path.startsWith("/tmp/rakazo-upload-"))).toBe(
      false,
    );
  });

  it("serves the screen through an authenticated tunnel to the sandbox port", async () => {
    const { provider, computer } = await started();
    const screen = await provider.connectScreen(computer, { view: "stream" }, ctx);
    const url = new URL(screen.url!);
    expect(url.origin).toMatch(/^http:\/\/screen\.invalid:\d+$/);
    expect(screen.tunnel).toBe(
      `wss://api.digitalocean.com/v2/harness-runtime/sessions/${computer.providerRef}/port-forward/${url.port}`,
    );
    expect(screen.headers).toEqual({ authorization: "Bearer test-do" });
  });

  it("pauses on stop and resumes the same sandbox on the next start", async () => {
    const { emulator, provider, computer } = await started();
    await provider.stop(computer, ctx);
    expect(emulator.sessions.get(computer.providerRef)!.status).toBe("SESSION_STATUS_PAUSED");
    const again = await provider.provision(
      { ...request, providerRef: computer.providerRef, providerKind: "digitalocean" },
      ctx,
    );
    expect(again).toMatchObject({ providerRef: computer.providerRef, fresh: false });
    expect(emulator.requests).toContain(`POST /sessions/${computer.providerRef}/resume`);
  });

  it("replaces a sandbox DigitalOcean no longer has", async () => {
    const { emulator, provider, computer } = await started();
    emulator.sessions.delete(computer.providerRef);
    const replaced = await provider.provision(
      { ...request, providerRef: computer.providerRef, providerKind: "digitalocean" },
      ctx,
    );
    expect(replaced.fresh).toBe(true);
    expect(replaced.providerRef).not.toBe(computer.providerRef);
  });

  it("reports DigitalOcean's rate limit with its wait", async () => {
    const emulator = new DigitalOceanEmulator();
    emulator.rateLimits = () => true;
    await expect(new DigitalOceanApi("test-do", emulator.fetch).session("any")).rejects.toEqual(
      expect.objectContaining({ constructor: SandboxRateLimitError, retryAfterMs: 7_000 }),
    );
  });
});

describe("DigitalOcean command stream", () => {
  const streamed = (body: string) =>
    new DigitalOceanApi("test-do", async () => {
      // Split mid-event, so the reader must join chunks before parsing.
      const bytes = new TextEncoder().encode(body);
      return new Response(
        new ReadableStream({
          start(controller) {
            for (let at = 0; at < bytes.length; at += 7)
              controller.enqueue(bytes.slice(at, at + 7));
            controller.close();
          },
        }),
      );
    });
  const exec = (api: DigitalOceanApi) => {
    const output: Buffer[] = [];
    return api
      .exec("session", {
        argv: ["true"],
        timeoutMs: 1_000,
        maxOutputBytes: 1024,
        onOutput: (_, data) => output.push(data),
      })
      .then((outcome) => ({ outcome, output: Buffer.concat(output) }));
  };

  it("joins output split across chunks and keeps its bytes", async () => {
    const binary = Buffer.from([0, 255, 10, 13]);
    const result = await exec(
      streamed(
        `event: stdout\r\ndata: {"data":"${binary.toString("base64")}"}\r\n\r\nevent: exit\r\ndata: {"exit_code":3}\r\n\r\n`,
      ),
    );
    expect(result.outcome).toEqual({ exitCode: 3 });
    expect(result.output.equals(binary)).toBe(true);
  });

  it("fails a stream that ends without an exit", async () => {
    await expect(exec(streamed('event: stdout\ndata: {"data":"aGk="}\n\n'))).rejects.toThrow(
      /ended early/,
    );
  });

  it("flushes trailing incomplete UTF-8 bytes at EOF instead of dropping them", async () => {
    const prefix = new TextEncoder().encode('event: exit\ndata: {"exit_code":0}');
    const truncated = new Uint8Array(prefix.length + 1);
    truncated.set(prefix);
    truncated[prefix.length] = 0xc3;
    const api = new DigitalOceanApi(
      "test-do",
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(truncated);
              controller.close();
            },
          }),
        ),
    );
    await expect(exec(api)).rejects.toThrow(SyntaxError);
  });
});
