import { duplexPair } from "node:stream";
import { text } from "node:stream/consumers";
import type { Sandbox } from "@clusterbase/sdk";
import { SandboxClient, SandboxError } from "@clusterbase/sdk";
import type { AdapterContext, PageBrowserCommand } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { isSandboxGoneError } from "../../../computers/sandbox/sandbox-errors.js";
import { cleanupTestDesktop } from "./clusterbase-live.fixture.js";
import { ClusterbaseSandbox } from "./clusterbase-sandbox.js";
import { emulatedClusterbase } from "./clusterbase-sandbox.test-support.js";

async function collect<T>(source: AsyncIterable<T>) {
  const events = [];
  for await (const event of source) events.push(event);
  return events;
}

const context = {
  operationId: "qualification",
  traceId: "qualification",
  botId: "qualification-bot",
  spaceId: "qualification",
  userId: "qualification",
  signal: AbortSignal.timeout(360_000),
} satisfies AdapterContext;

it("rejects a shared computer before allocating a sandbox", async () => {
  const client = new SandboxClient();
  try {
    await expect(
      new ClusterbaseSandbox(client).provision({ botId: "shared-home", homePath: "" }, context),
    ).rejects.toThrow("dedicated");
  } finally {
    client.close();
  }
});

it.each([false, true])(
  "keeps environment values out of command arguments (pty=%s)",
  async (pty) => {
    const client = new SandboxClient();
    const ref = { id: "key", providerRef: "key", kind: "clusterbase", botId: context.botId };
    const run = vi.fn().mockResolvedValue({ exitCode: 0 });
    const writeText = vi.fn();
    const start = vi.fn().mockResolvedValue({
      detach() {},
      async *[Symbol.asyncIterator]() {
        yield { type: "exit", exitCode: 0 };
      },
    });
    vi.spyOn(client, "getByKey").mockResolvedValue({
      initial: { status: "running" },
      commands: { run },
      files: { writeText },
      terminals: { start },
    } as unknown as Sandbox);
    try {
      const provider = new ClusterbaseSandbox(client);
      await collect(
        provider.execute(ref, { argv: ["example"], env: { KEY: "fake-value" }, pty }, context),
      );
      expect(writeText.mock.calls[0]?.[1]).toContain("fake-value");
      const commands = JSON.stringify([run.mock.calls, start.mock.calls]);
      expect(commands).toContain("example");
      expect(commands).not.toContain("fake-value");
      expect(run.mock.calls.at(-1)?.[0]).toBe("rm");
    } finally {
      client.close();
    }
  },
);

it("decodes split PTY frames and terminates only abandoned sessions", async () => {
  const client = new SandboxClient();
  const ref = { id: "key", providerRef: "key", kind: "clusterbase", botId: context.botId };
  const provider = new ClusterbaseSandbox(client);
  const detach = vi.fn();
  const terminate = vi.fn();
  const terminal = {
    id: "session",
    detach,
    async *[Symbol.asyncIterator]() {
      const bytes = new TextEncoder().encode("€");
      yield { type: "output", data: bytes.slice(0, 1) };
      yield { type: "output", data: bytes.slice(1) };
      yield { type: "exit", exitCode: 17 };
    },
  };
  vi.spyOn(client, "getByKey").mockResolvedValue({
    initial: { status: "running" },
    terminals: { start: async () => terminal, terminate },
  } as unknown as Sandbox);
  const run = () => provider.execute(ref, { argv: ["example"], pty: true }, context);
  try {
    expect(await collect(run())).toEqual([
      { type: "stdout", data: "€" },
      { type: "exit", code: 17 },
    ]);
    expect(terminate).not.toHaveBeenCalled();
    for await (const event of run()) {
      expect(event.type).toBe("stdout");
      break;
    }
    expect(detach).toHaveBeenCalledTimes(2);
    expect(terminate).toHaveBeenCalledWith("session", expect.objectContaining({ timeoutMs: 5000 }));
  } finally {
    client.close();
  }
});

it("pauses without deleting and resumes only on prepare", async () => {
  const provider = emulatedClusterbase();
  const request = {
    botId: context.botId,
    homePath: "",
    beginCreate: async () => ({ key: "desktop" }),
  };
  const ref = await provider.provision(request, context);
  expect(provider.describe().capabilities.persistentHome).toBe(true);
  expect(await provider.isRunning(ref, context)).toBe(true);
  expect(await provider.isStopped(ref, context)).toBe(false);
  await provider.stop(ref, context);
  await provider.stop(ref, context);
  expect(await provider.isRunning(ref, context)).toBe(false);
  expect(await provider.isStopped(ref, context)).toBe(true);
  const saved = await provider.provision(
    { ...request, providerRef: ref.providerRef, resumeOnly: true },
    context,
  );
  expect(saved.fresh).toBe(false);
  expect(await provider.isRunning(saved, context)).toBe(false);
  await provider.prepare(saved, context);
  expect(await provider.isRunning(saved, context)).toBe(true);
});

it("reports missing guest state as unknown without waking the desktop", async () => {
  const client = new SandboxClient();
  const provider = new ClusterbaseSandbox(client);
  const ref = { id: "key", providerRef: "key", kind: "clusterbase", botId: context.botId };
  vi.spyOn(client, "getByKey").mockResolvedValue({ initial: { status: "running" } } as Sandbox);
  try {
    await expect(provider.isRunning(ref, context)).rejects.toThrow("guest state is unavailable");
    await expect(provider.isStopped(ref, context)).rejects.toThrow("guest state is unavailable");
  } finally {
    client.close();
  }
});

it.each(["deleted", "purged"])(
  "treats a %s desktop as gone for export and teardown",
  async (state) => {
    const client = new SandboxClient();
    const provider = new ClusterbaseSandbox(client);
    const ref = { id: "key", providerRef: "key", kind: "clusterbase", botId: context.botId };
    const lookup = vi.spyOn(client, "getByKey");
    if (state === "deleted")
      lookup.mockResolvedValue({ initial: { status: "deleted" } } as Sandbox);
    else lookup.mockRejectedValue(new SandboxError("not_found"));
    try {
      await expect(provider.exportWorkspace(ref, context).next()).rejects.toSatisfy(
        isSandboxGoneError,
      );
      const beginCreate = vi.fn();
      await expect(
        provider.provision(
          {
            botId: context.botId,
            homePath: "",
            providerRef: ref.providerRef,
            savedAt: new Date(),
            resumeOnly: true,
            beginCreate,
          },
          context,
        ),
      ).rejects.toSatisfy(isSandboxGoneError);
      expect(beginCreate).not.toHaveBeenCalled();
      await provider.destroy(ref, context);
      await provider.stop(ref, context);
      lookup.mockRejectedValue(new SandboxError("permission_denied"));
      await expect(provider.destroy(ref, context)).rejects.toMatchObject({
        code: "permission_denied",
      });
    } finally {
      client.close();
    }
  },
);

it("fails before allocating when the durable reservation cannot be recorded", async () => {
  const client = new SandboxClient();
  const create = vi.spyOn(client, "create");
  const beginCreate = vi.fn().mockRejectedValue(new Error("queue unavailable"));
  try {
    await expect(
      new ClusterbaseSandbox(client).provision(
        { botId: "qualification-bot", homePath: "", beginCreate },
        context,
      ),
    ).rejects.toThrow("queue unavailable");
    expect(create).not.toHaveBeenCalled();
  } finally {
    client.close();
  }
});

it("recovers the same desktop on restart and cleans up by key after a lost reply", async () => {
  const client = new SandboxClient();
  const desktop = {
    id: "sbx_one",
    initial: { status: "running" },
    delete: vi.fn().mockResolvedValue({ status: "deleted" }),
  } as unknown as Sandbox;
  const create = vi
    .spyOn(client, "create")
    .mockRejectedValueOnce(new Error("lost"))
    .mockResolvedValue(desktop);
  const lookup = vi.spyOn(client, "getByKey").mockResolvedValue(desktop);
  const request = {
    botId: "qualification-bot",
    homePath: "",
    beginCreate: async () => ({ key: "stable-key" }),
  };
  try {
    await expect(new ClusterbaseSandbox(client).provision(request, context)).rejects.toThrow(
      "lost",
    );
    const restarted = new ClusterbaseSandbox(client);
    const ref = await restarted.provision(request, { ...context, operationId: "another-run" });
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      template: { system: "desktop" },
      ttlSeconds: 0,
    });
    expect(create.mock.calls.map(([options]) => options.idempotencyKey)).toEqual([
      "stable-key",
      "stable-key",
    ]);
    expect(ref.providerRef).toBe("stable-key");
    await restarted.deleteMachine(
      { provider: "clusterbase", machineId: ref.providerRef },
      context.signal,
    );
    expect(lookup).toHaveBeenCalledWith("stable-key", expect.anything());
    expect(desktop.delete).toHaveBeenCalledOnce();
  } finally {
    client.close();
  }
});

// Uses the published SDK against a short-lived desktop owned by the configured account.
it.runIf(process.env.CLUSTERBASE_LIVE_TEST === "1")(
  "reopens a dedicated desktop from its stored reference",
  async () => {
    const options = { organizationId: process.env.CLUSTERBASE_ORGANIZATION_ID };
    const firstClient = new SandboxClient(options);
    const secondClient = new SandboxClient(options);
    const first = new ClusterbaseSandbox(firstClient);
    const second = new ClusterbaseSandbox(secondClient);
    const key = crypto.randomUUID();
    const request = {
      botId: "qualification-bot",
      homePath: "",
      beginCreate: async () => ({ key }),
    };
    try {
      const ref = await first.provision(request, context);
      await first.prepare(ref, context);
      const content = Uint8Array.of(0, 255, 17);
      await first.writeFile(ref, { path: "qualification.bin", content }, context);
      await first.stop(ref, context);
      expect(await second.isRunning(ref, context)).toBe(false);
      const saved = await second.provision({ ...request, providerRef: ref.providerRef }, context);
      expect(saved.fresh).toBe(false);
      await second.prepare(saved, context);
      expect(await second.isRunning(saved, context)).toBe(true);
      expect(await second.listFiles(saved, ".", context)).toContainEqual({
        path: "qualification.bin",
        kind: "file",
        size: 3,
      });
      const received = await second.readFile(saved, "qualification.bin", context);
      expect([...received]).toEqual([...content]);
      const events = await collect(
        second.execute(saved, { argv: ["od", "-An", "-tu1", "qualification.bin"] }, context),
      );
      expect(events.at(-1)).toEqual({ type: "exit", code: 0 });
      expect(events[0]).toEqual({ type: "stdout", data: expect.stringMatching(/0\s+255\s+17/) });
      const pty = await collect(
        second.execute(
          saved,
          {
            argv: ["sh", "-c", 'test -t 1 && test "$CHECK" = ready && printf ready && exit 17'],
            env: { CHECK: "ready" },
            pty: true,
          },
          context,
        ),
      );
      expect(pty.at(-1)).toEqual({ type: "exit", code: 17 });
      expect(pty.flatMap((event) => (event.type === "stdout" ? [event.data] : [])).join("")).toBe(
        "ready",
      );
      const session = await second.connectScreen(saved, { view: "stream" }, context);
      try {
        expect(new URL(session.url!).protocol).toBe("https:");
        const frame = await second.observe(saved, context);
        expect([...frame.image.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
        await second.sendInput(
          saved,
          { kind: "key", key: "Escape" },
          { leaseId: "qualification", holder: "bot", fence: 1 },
          context,
        );
        expect(
          await second.act(
            saved,
            { actions: [{ kind: "key", key: "Escape" }], observe: false },
            context,
          ),
        ).toEqual({ completed: 1 });
        const sandbox = await secondClient.getByKey(saved.providerRef);
        const [shell, user] = duplexPair();
        const output = text(user);
        const command = Buffer.from(
          "touch new-file && echo edited >> qualification.bin && printf 'uid=%s\\n' \"$(id -u)\"; exit\n",
        );
        const header = Buffer.alloc(5);
        header.writeUInt32BE(command.length, 1);
        user.write(Buffer.concat([header, command]));
        const [, response] = await Promise.all([
          second.serveControlStream(
            saved,
            { kind: "terminal" },
            shell,
            AbortSignal.timeout(30_000),
          ),
          output,
        ]);
        expect(response).toMatch(/uid=[1-9]\d*/);
        expect(await sandbox.terminals.list()).toHaveLength(0);
        const control = await sandbox.desktop.acquireControl();
        await control.release();
      } finally {
        await session.close();
      }
    } finally {
      try {
        await cleanupTestDesktop(secondClient, key);
      } finally {
        firstClient.close();
        secondClient.close();
      }
    }
  },
  490_000,
);

it.runIf(process.env.CLUSTERBASE_LIVE_TEST === "1")(
  "drives the visible page and reconnects to it after pause",
  async () => {
    const options = { organizationId: process.env.CLUSTERBASE_ORGANIZATION_ID };
    const client = new SandboxClient(options);
    const other = new SandboxClient(options);
    const provider = new ClusterbaseSandbox(client);
    const key = crypto.randomUUID();
    try {
      const ref = await provider.provision(
        { botId: context.botId, homePath: "", beginCreate: async () => ({ key }) },
        context,
      );
      await provider.prepare(ref, context);
      await provider.writeFile(
        ref,
        {
          path: "index.html",
          content: Buffer.from(
            '<title>Page fixture</title><input aria-label="Note"><button onclick="document.title=document.querySelector(\'input\').value">Save</button>',
          ),
        },
        context,
      );
      const start = await collect(
        provider.execute(
          ref,
          {
            argv: [
              "systemd-run",
              "--quiet",
              "--working-directory=/workspace",
              "python3",
              "-m",
              "http.server",
              "18762",
              "--bind",
              "127.0.0.1",
            ],
          },
          context,
        ),
      );
      expect(start.at(-1)).toMatchObject({ type: "exit", code: 0 });
      const url = "http://127.0.0.1:18762/";
      expect(
        await provider.pageBrowser(ref, { command: "purchase_check", desktop: true }, context),
      ).toMatchObject({ ok: true, purchase: null });
      const hydration: PageBrowserCommand = {
        command: "hydrate_session",
        connectionId: "fixture",
        revision: 1,
        sites: [
          {
            siteKey: "fixture",
            origin: new URL(url).origin,
            cookies: [],
            indexedDB: [],
            localStorage: [{ name: "test-value", value: "stored" }],
          },
        ],
      };
      expect(await provider.pageBrowser(ref, hydration, context)).toMatchObject({ ok: true });
      const page = await provider.pageBrowser(ref, { command: "navigate", url }, context);
      expect(page).toMatchObject({ ok: true, title: "Page fixture" });
      expect(
        await provider.pageBrowser(ref, { command: "purchase_check", desktop: true }, context),
      ).toMatchObject({ ok: true, purchase: null });
      const snap = await provider.pageBrowser(ref, { command: "snapshot" }, context);
      const note = snap.elements?.find((e) => e.name === "Note");
      const save = snap.elements?.find((e) => e.name === "Save");
      if (!note || !save) throw new Error("Missing form controls");
      expect(
        await provider.pageBrowser(
          ref,
          {
            command: "act",
            actions: [
              { kind: "fill", ref: note.ref, text: "Saved note" },
              { kind: "click", ref: save.ref },
            ],
          },
          context,
        ),
      ).toMatchObject({ ok: true, completed: 2 });
      await provider.stop(ref, context);
      const restarted = new ClusterbaseSandbox(other);
      await restarted.prepare(ref, context);
      expect(await restarted.pageBrowser(ref, { command: "snapshot" }, context)).toMatchObject({
        ok: true,
        url,
        title: "Saved note",
      });
      expect(
        await restarted.pageBrowser(
          ref,
          {
            command: "run",
            code: "print(page.title(), page.evaluate(\"localStorage.getItem('test-value')\"))",
            timeoutMs: 55_000,
          },
          context,
        ),
      ).toMatchObject({ ok: true, output: "Saved note stored\n" });
    } finally {
      try {
        await cleanupTestDesktop(other, key);
      } finally {
        client.close();
        other.close();
      }
    }
  },
  490_000,
);

it("keeps browser input private and releases control without replaying a timed-out action", async () => {
  const client = new SandboxClient();
  const ref = { id: "key", providerRef: "key", kind: "clusterbase", botId: context.botId };
  const release = vi.fn();
  const writeText = vi.fn();
  const run = vi.fn(async (program: string, _args: string[]) =>
    program === "bash"
      ? { timedOut: true, exitCode: 1, stdout: "", error: "timeout" }
      : { exitCode: 0, stdout: "" },
  );
  const lookup = vi.spyOn(client, "getByKey").mockResolvedValue({
    initial: { status: "running" },
    desktop: { acquireControl: async () => ({ release }) },
    commands: { run },
    files: { writeText },
  } as unknown as Sandbox);
  const provider = new ClusterbaseSandbox(client);
  const request: PageBrowserCommand = {
    command: "act",
    actions: [{ kind: "fill", ref: "e1", text: "private example" }],
  };
  try {
    await expect(
      provider.pageBrowser(ref, { command: "snapshot" }, { ...context, botId: "another-bot" }),
    ).rejects.toThrow("dedicated bot");
    expect(lookup).not.toHaveBeenCalled();
    await expect(provider.pageBrowser(ref, request, context)).rejects.toThrow("Inspect the screen");
    expect(JSON.stringify(run.mock.calls)).not.toContain("private example");
    expect(run.mock.calls.filter(([program]) => program === "bash")).toHaveLength(1);
    expect(JSON.parse(writeText.mock.calls[0]?.[1])).toEqual(request);
    expect(run.mock.calls.at(-1)?.[0]).toBe("rm");
    expect(release).toHaveBeenCalledOnce();
  } finally {
    client.close();
  }
});
