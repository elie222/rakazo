import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEMO_SCOPE, DEMO_TOKEN, localMcpFixture } from "./local-mcp.test-support.js";
import type { LocalMcpHost } from "./local-mcp-host.js";
import type {
  LocalMcpCallResult,
  LocalMcpImport,
  LocalMcpScope,
  LocalMcpServer,
} from "./local-mcp-protocol.js";

let fixture: Awaited<ReturnType<typeof localMcpFixture>>;
beforeEach(async () => {
  fixture = await localMcpFixture();
  await fixture.writeConfig({ demo: fixture.entry() });
});
afterEach(() => fixture.close());

const live = () => new AbortController().signal;

const importServers = (host: LocalMcpHost, runId?: string, scope: LocalMcpScope = DEMO_SCOPE) =>
  host.handle(scope, { kind: "import" }, { runId, signal: live() }) as Promise<LocalMcpImport>;

async function listed(host: LocalMcpHost, scope: LocalMcpScope = DEMO_SCOPE) {
  const { servers } = (await host.handle(scope, { kind: "list" }, { signal: live() })) as {
    servers: LocalMcpServer[];
  };
  return servers;
}

async function use(
  host: LocalMcpHost,
  serverId: string,
  tool: string,
  args: Record<string, unknown> = {},
  { scope = DEMO_SCOPE, signal = live() }: { scope?: LocalMcpScope; signal?: AbortSignal } = {},
) {
  const result = (await host.handle(
    scope,
    { kind: "call", serverId, tool, args },
    { signal },
  )) as LocalMcpCallResult;
  return (result.content[0] as { text: string }).text;
}

async function connected(options?: Parameters<typeof fixture.host>[0]) {
  const host = fixture.host(options);
  expect(await importServers(host)).toMatchObject({ status: "connected", connected: ["demo"] });
  const [server] = await listed(host);
  return { host, id: server!.id };
}

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("local MCP servers", () => {
  it("runs nothing until the person approves the exact launch, then lists its tools", async () => {
    const host = fixture.host();
    fixture.answers.approve = async () => {
      expect(await fixture.launches()).toEqual([]);
      return "allow";
    };
    expect(await listed(host)).toEqual([]);
    await importServers(host);

    const [review] = fixture.reviews;
    expect(review!.launch.join("\n")).toContain(JSON.stringify(process.execPath));
    expect(review!.launch).toContain("env DEMO_TOKEN=••••");
    expect(JSON.stringify(review)).not.toContain(DEMO_TOKEN);
    const [server] = await listed(host);
    expect(server!.tools.map((tool) => tool.name)).toContain("open_item");
    // Nothing the server learns about it says where it is or how it runs.
    expect(JSON.stringify(server)).not.toContain(fixture.root);
    expect(JSON.stringify(server)).not.toContain(DEMO_TOKEN);
    // An ordinary setting's value is ordinary text in a tool too.
    expect(JSON.stringify(server)).toContain("in production");
    expect(await fixture.launches()).toHaveLength(1);
  });

  it("launches nothing when declined and does not ask again in that run", async () => {
    const host = fixture.host();
    fixture.answers.approve = async () => "stop";
    expect(await importServers(host, "run-1")).toMatchObject({ status: "cancelled" });
    await expect(importServers(host, "run-1")).rejects.toThrow("already closed the import");
    fixture.answers.choose = async () => null;
    expect(await importServers(host, "run-2")).toMatchObject({ status: "cancelled" });
    expect(await fixture.launches()).toEqual([]);
    expect(await listed(host)).toEqual([]);
  });

  it("keeps handles between calls and apart between chats, bots and spaces", async () => {
    const { host, id } = await connected();
    const handle = await use(host, id, "open_item", { title: "first" });
    expect(await use(host, id, "read_item", { handle })).toBe("first");
    for (const scope of [
      { ...DEMO_SCOPE, threadId: "thread-2" },
      { ...DEMO_SCOPE, botId: "bot-2" },
    ])
      expect(await use(host, id, "read_item", { handle }, { scope })).toBe("unknown handle");
    // An approval holds only for the space it was given in, and only for that account.
    const elsewhere = { ...DEMO_SCOPE, spaceId: "space-2" };
    expect(await listed(host, elsewhere)).toEqual([]);
    await expect(use(host, id, "open_item", { title: "x" }, { scope: elsewhere })).rejects.toThrow(
      "not approved",
    );
    const other = fixture.host({ identity: { userId: "user-2", deviceId: "device-1" } });
    expect(await listed(other)).toEqual([]);
    await expect(use(other, id, "read_item", { handle })).rejects.toThrow("not approved");
  });

  it("shares one process between calls that arrive together", async () => {
    const { host, id } = await connected({ lostGraceMs: 60_000 });
    const scope = { ...DEMO_SCOPE, threadId: "thread-2" };
    const open = (title: string) => use(host, id, "open_item", { title }, { scope });
    expect((await Promise.all([open("a"), open("b")])).sort()).toEqual(["item-1", "item-2"]);
    expect(await fixture.launches()).toHaveLength(2);
    await host.endSessions();
    const [first, second] = await Promise.allSettled([open("c"), open("d")]);
    expect([first!.status, second!.status]).toEqual(["rejected", "rejected"]);
    expect(await fixture.launches()).toHaveLength(2);
  });

  it("says why a server could not be offered without blaming the person", async () => {
    await fixture.writeConfig({ demo: { command: "no-such-command" } });
    const host = fixture.host();
    expect(await importServers(host, "run-1")).toMatchObject({
      status: "nothing_to_import",
      notConnected: [{ name: "demo", reason: expect.stringContaining("not found") }],
    });
    expect(fixture.reviews).toEqual([]);
    await fixture.writeConfig({ demo: fixture.entry() });
    expect(await importServers(host, "run-1")).toMatchObject({ status: "connected" });
  });

  it("refuses a changed config, stops the old process and needs a new approval", async () => {
    const { host, id } = await connected();
    const [before] = await fixture.launches();
    await fixture.writeConfig({ demo: fixture.entry(["--changed"]) });
    await expect(use(host, id, "open_item", { title: "x" })).rejects.toThrow("config changed");
    expect(await fixture.launches()).toHaveLength(1);
    await vi.waitFor(() => expect(running(before!.pid)).toBe(false), { timeout: 5_000 });

    await importServers(host);
    expect(fixture.reviews.at(-1)!.launch.join("\n")).toContain("--changed");
    const [server, ...rest] = await listed(host);
    expect(rest).toEqual([]);
    // Standing tool rules name the id, so they must not carry over to another command.
    expect(server!.id).not.toBe(id);
    expect(await use(host, server!.id, "open_item", { title: "x" })).toBe("item-1");
  });

  it("reports a crash once, then starts over", async () => {
    const { host, id } = await connected();
    await use(host, id, "open_item", { title: "first" });
    await expect(use(host, id, "crash")).rejects.toThrow("stopped before it answered");
    expect(await use(host, id, "open_item", { title: "second" })).toBe("item-1");
  });

  it("never runs a call meant for a session that ended", async () => {
    const { host, id } = await connected();
    await use(host, id, "open_item", { title: "first" });
    const [first] = await fixture.launches();
    await host.endSessions();
    await vi.waitFor(() => expect(running(first!.pid)).toBe(false), { timeout: 5_000 });
    await expect(use(host, id, "read_item", { handle: "item-1" })).rejects.toThrow("session ended");
    expect(await fixture.launches()).toHaveLength(1);
    expect(await use(host, id, "open_item", { title: "second" })).toBe("item-1");

    // The app restarting is a lost session too.
    await host.close();
    const restarted = fixture.host();
    await expect(use(restarted, id, "read_item", { handle: "item-1" })).rejects.toThrow(
      "session ended",
    );
    expect(await use(restarted, id, "read_item", { handle: "item-1" })).toBe("unknown handle");
  });

  it("stops and forgets a removed server", async () => {
    const { host, id } = await connected();
    const [launched] = await fixture.launches();
    const pending = use(host, id, "get_never");
    const settled = expect(pending).rejects.toThrow();
    await vi.waitFor(async () => expect(await host.servers()).toHaveLength(1));
    await host.remove(id);
    await settled;
    await vi.waitFor(() => expect(running(launched!.pid)).toBe(false), { timeout: 5_000 });
    expect(await listed(host)).toEqual([]);
    await expect(use(host, id, "open_item", { title: "x" })).rejects.toThrow("not approved");
    await expect(use(fixture.host(), id, "open_item", { title: "x" })).rejects.toThrow(
      "not approved",
    );
  });

  it("starts nothing for a call still waiting when its server is removed", async () => {
    const { host, id } = await connected();
    const scope = { ...DEMO_SCOPE, threadId: "thread-2" };
    const call = use(host, id, "open_item", { title: "x" }, { scope });
    const refused = expect(call).rejects.toThrow("not approved");
    // Finishes while the call is still reading the config from disk.
    await host.remove(id);
    await refused;
    expect(await fixture.launches()).toHaveLength(1);
  });

  it("still stops a server whose call was cancelled before it started", async () => {
    const { host, id } = await connected({ idleMs: 50 });
    const cancelled = new AbortController();
    const { write } = fixture.storage;
    // The call saves its session just before it starts one.
    fixture.storage.write = async (contents) => {
      cancelled.abort();
      await write(contents);
    };
    const scope = { ...DEMO_SCOPE, threadId: "thread-2" };
    await expect(
      use(host, id, "open_item", { title: "x" }, { scope, signal: cancelled.signal }),
    ).rejects.toThrow();
    await vi.waitFor(
      async () => {
        const launches = await fixture.launches();
        expect(launches).toHaveLength(2);
        for (const { pid } of launches) expect(running(pid)).toBe(false);
      },
      { timeout: 5_000 },
    );
  });

  it("passes no app environment, uses no shell and hides configured secrets", async () => {
    vi.stubEnv("SYNTHETIC_APP_SECRET", "not-for-servers");
    const literal = "$(exit 1); `id` && $HOME";
    await fixture.writeConfig({ demo: fixture.entry([literal]) });
    const { host, id } = await connected();
    const [launch] = await fixture.launches();
    expect(launch!.args).toEqual([literal]);
    expect(launch!.env).toContain("DEMO_TOKEN");
    expect(launch!.env).not.toContain("SYNTHETIC_APP_SECRET");
    expect(await use(host, id, "get_secret")).not.toContain(DEMO_TOKEN);
    vi.unstubAllEnvs();
  });

  it("bounds slow and oversized answers, and keeps the session after a cancelled call", async () => {
    const { host, id } = await connected({ callTimeoutMs: 1_000 });
    const handle = await use(host, id, "open_item", { title: "first" });
    await expect(use(host, id, "get_never")).rejects.toThrow("timed out");
    await expect(use(host, id, "get_large")).rejects.toThrow("too large");
    const cancelled = new AbortController();
    const pending = use(host, id, "get_never", {}, { signal: cancelled.signal });
    cancelled.abort();
    await expect(pending).rejects.toThrow();
    expect(await use(host, id, "read_item", { handle })).toBe("first");
  });
});
