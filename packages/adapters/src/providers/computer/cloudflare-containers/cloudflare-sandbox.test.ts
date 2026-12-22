import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { FakeCloudflare, providerFor } from "./cloudflare-sandbox.test-support.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};
const computer: ComputerRef = {
  id: "rakazo-box",
  botId: "bot-a",
  kind: "cloudflare-containers",
  providerRef: "rakazo-box",
};
const reconnect = {
  botId: "bot-a",
  homePath: "/unused",
  providerKind: "cloudflare-containers",
  providerRef: "rakazo-box",
} as const;

describe("CloudflareSandboxProvider", () => {
  it("starts a new container for a new computer", async () => {
    const fake = new FakeCloudflare();
    const created = await providerFor(fake, { instance: "standard-3" }).provision(
      { botId: "bot-a", homePath: "/unused" },
      context,
    );
    expect(created).toMatchObject({ kind: "cloudflare-containers", botId: "bot-a", fresh: true });
    // The Worker accepts only names of this shape.
    expect(created.providerRef).toMatch(/^rakazo-[0-9a-f]{16}$/);
    expect(fake.machines.get(created.providerRef!)?.created).toMatchObject({
      botId: "bot-a",
      instance: "standard-3",
    });
  });

  it("reconnects to a running container and replaces a stopped one", async () => {
    const fake = new FakeCloudflare();
    fake.machines.set("rakazo-box", { botId: "bot-a", running: true });
    const provider = providerFor(fake);
    expect(await provider.provision(reconnect, context)).toMatchObject({
      providerRef: "rakazo-box",
      fresh: false,
    });
    fake.machines.set("rakazo-box", { botId: "bot-a", running: false });
    expect(await provider.provision(reconnect, context)).toMatchObject({ fresh: true });
    expect(fake.machines.has("rakazo-box")).toBe(false);
  });

  it("keeps a running container that does not answer, with its unsaved files", async () => {
    const fake = new FakeCloudflare(() => ({ code: 1 }));
    fake.machines.set("rakazo-box", { botId: "bot-a", running: true });
    await expect(
      providerFor(fake, { readyTimeoutMs: 1 }).provision(reconnect, context),
    ).rejects.toThrow();
    expect([...fake.machines.keys()]).toEqual(["rakazo-box"]);
  });

  it("never reuses or deletes another bot's container", async () => {
    const fake = new FakeCloudflare();
    fake.machines.set("rakazo-box", { botId: "bot-b", running: true });
    const provider = providerFor(fake);
    await expect(provider.provision(reconnect, context)).rejects.toThrow("belongs to another bot");
    await expect(provider.destroy(computer, context)).rejects.toThrow("belongs to another bot");
    expect(fake.machines.has("rakazo-box")).toBe(true);
  });

  it("reports why a container failed to start, without waiting, and deletes it", async () => {
    const fake = new FakeCloudflare();
    fake.startFailure = "no capacity";
    await expect(
      providerFor(fake).provision({ botId: "bot-a", homePath: "/unused" }, context),
    ).rejects.toThrow("no capacity");
    expect(fake.machines.size).toBe(0);
  });

  it("routes a screen through the Worker by header, keeping its port out of the address", async () => {
    const fake = new FakeCloudflare((command) =>
      command.some((arg) => arg.includes("RAKAZO_DESKTOP="))
        ? { stdout: "RAKAZO_DESKTOP=0:view-token\n" }
        : {},
    );
    fake.machines.set("rakazo-box", { botId: "bot-a", running: true });
    const session = await providerFor(fake).connectScreen(
      computer,
      { view: "stream", interactive: false },
      context,
    );
    expect(session.url).toMatch(/^https:\/\/computers\.example\.test\/embed\.html\?/);
    expect(session.headers).toMatchObject({
      Authorization: "Bearer test-token",
      "X-Rakazo-Computer": "rakazo-box",
      "X-Rakazo-Port": expect.stringMatching(/^61\d\d$/),
    });
  });

  it("reports a stopped container as gone, so its computer is replaced", async () => {
    const fake = new FakeCloudflare();
    fake.machines.set("rakazo-box", { botId: "bot-a", running: false });
    await expect(providerFor(fake).listFiles(computer, "", context)).rejects.toMatchObject({
      name: "SandboxNotFoundError",
    });
  });
});
