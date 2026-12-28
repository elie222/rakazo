import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext, ComputerRef, ProcessEvent } from "@rakazo/adapter-kit";
import { SandboxMemoryFullError, SandboxUnavailableError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ExecComputer } from "../../../computers/sandbox/exec-computer.js";
import { isSandboxGoneError } from "../../../computers/sandbox/sandbox-errors.js";
import {
  assertSandboxReadLimit,
  assertSandboxWorkspaceContract,
  provisionPrepared,
} from "../../../computers/sandbox/sandbox-test-support.js";
import { ComputerBrowserProvider } from "../../../computers/screens/computer-browser.js";
import { AppleContainerSandboxProvider, localVmFirewall } from "./apple-container-sandbox.js";
import { fakeCli, removeFakeClis } from "./apple-container-sandbox.test-support.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

afterAll(removeFakeClis);

const ref = (name: string, botId = "bot-a"): ComputerRef => ({
  id: name,
  botId,
  kind: "local-vm",
  providerRef: name,
});

function firewallCalls(calls: { argv: string[]; stdin?: string }[]) {
  return calls.filter((call) => call.argv.includes("nft"));
}

async function collect(events: AsyncIterable<ProcessEvent>) {
  const out: ProcessEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe("AppleContainerSandboxProvider", () => {
  it.concurrent("exposes page tools and sends saved login fills to the screen helper on stdin", async () => {
    const { provider, calls } = fakeCli({ "rakazo-1": { botId: "bot-a" } });
    const browser = new ComputerBrowserProvider({ sandbox: provider });
    expect(browser.describe().capabilities.page).toBe(true);

    const password = "fake-vault-password";
    const actions = [
      {
        kind: "fill",
        ref: "e1",
        text: password,
        origin: "https://example.test",
        field: "password",
      } as const,
    ];
    await expect(browser.act(ref("rakazo-1"), { actions }, context)).resolves.toMatchObject({
      ok: true,
      completed: 1,
    });

    const helper = calls().find(({ argv }) =>
      argv.some((arg) => arg.includes("/usr/local/bin/rakazo-page-browser act")),
    );
    expect(helper?.argv).toContain("--interactive");
    expect(helper?.argv).not.toContain("--tty");
    expect(helper?.argv.at(-1)).toContain(
      "DISPLAY=:20 RAKAZO_CDP_PORT=9241 HOME='/home/rakazo' RAKAZO_BROWSER_ARGS_STDIN=1",
    );
    expect(helper?.argv.at(-1)).not.toContain(password);
    expect(helper?.stdin).toBe(`${JSON.stringify({ command: "act", actions })}\n`);
  });

  it.concurrent("starts the image command as the image user without privilege escalation", () => {
    const args = new AppleContainerSandboxProvider({ computerImage: "computer:test" }).runArgs(
      "rakazo-1",
      "bot-a",
    );
    expect(args.slice(0, 8)).toEqual([
      "run",
      "--detach",
      "--name",
      "rakazo-1",
      "--network",
      "rakazo-1",
      "--label",
      "rakazo.bot-id=bot-a",
    ]);
    expect(args.slice(args.indexOf("--cap-drop"), args.indexOf("--cap-drop") + 4)).toEqual([
      "--cap-drop",
      "ALL",
      "--cap-add",
      "CAP_NET_ADMIN",
    ]);
    expect(args.slice(args.indexOf("--uid"), args.indexOf("--uid") + 4)).toEqual([
      "--uid",
      "1000",
      "--gid",
      "1000",
    ]);
    expect(args.slice(args.indexOf("computer:test"))).toEqual([
      "computer:test",
      "--no-new-privs",
      "--",
      "/usr/bin/env",
      "-u",
      "LD_PRELOAD",
      "/bin/sh",
      "-c",
      "until [ -e /dev/shm/rakazo-firewall-ready ]; do /bin/sleep 0.1; done; exec /usr/local/bin/rakazo-computer",
    ]);
  });

  it.concurrent("starts a new VM at the chosen size, and at the default where none is chosen", async () => {
    const fake = fakeCli();
    await fake.provider.provision(
      { botId: "bot-a", homePath: "/unused", localSize: { memoryGb: 4, cpus: null } },
      context,
    );
    const sizeOf = (argv: string[]) => argv.slice(argv.indexOf("--cpus")).slice(0, 4);
    const { argv } = fake.calls().find((call) => call.argv[0] === "run")!;
    expect(sizeOf(argv)).toEqual(["--cpus", "2", "--memory", "4g"]);
    const cpusOnly = fake.provider.runArgs("rakazo-1", "bot-a", { memoryGb: null, cpus: 6 });
    expect(sizeOf(cpusOnly)).toEqual(["--cpus", "6", "--memory", "2g"]);
  });

  it.concurrent("offers less memory than the Mac has and no more CPUs", () => {
    const sizes = (options: ConstructorParameters<typeof AppleContainerSandboxProvider>[0]) =>
      new AppleContainerSandboxProvider(options).describe().capabilities.localSizes;
    const host = { memoryBytes: 8 * 1024 ** 3, cpus: 4 };
    expect(sizes({ host })).toEqual({
      memoryGb: [2, 4, 6],
      cpus: [1, 2, 4],
      defaults: { memoryGb: 2, cpus: 2 },
    });
    expect(sizes({ host, memory: "1536m", cpus: "3" })?.defaults).toEqual({
      memoryGb: 1.5,
      cpus: 3,
    });
    expect(sizes({ host, memory: "many", cpus: "many" })?.defaults).toEqual({
      memoryGb: null,
      cpus: null,
    });
  });

  it.concurrent("renders a firewall that only lets the gateway serve DNS and reach the screens", () => {
    const rules = localVmFirewall("192.168.70.1");
    expect(rules).toContain("ip daddr 192.168.70.1 meta l4proto { tcp, udp } th dport 53 accept");
    expect(rules.indexOf("th dport 53 accept")).toBeLessThan(
      rules.indexOf("ip daddr 192.168.70.1 reject"),
    );
    expect(rules).toContain("10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16");
    expect(rules).toContain("meta nfproto ipv6 reject");
    expect(rules).not.toContain("ip6 daddr");
    expect(rules).toContain("policy drop;");
    expect(rules).toContain("ip saddr 192.168.70.1 tcp dport { 6080, 6100 } accept");
    expect(() => localVmFirewall("192.168.70.1; flush ruleset")).toThrow(/invalid VM gateway/);
  });

  it.concurrent("provisions a VM on its own network and locks it down as root", async () => {
    const fake = fakeCli();
    const computer = await fake.provider.provision(
      { botId: "bot-a", homePath: "/unused" },
      context,
    );
    expect(computer).toMatchObject({ botId: "bot-a", kind: "local-vm", fresh: true });
    const name = computer.providerRef!;
    const calls = fake.calls();
    expect(calls.map((call) => call.argv.slice(0, 2).join(" "))).toEqual(
      expect.arrayContaining(["network create", `run --detach`]),
    );
    expect(calls.find((call) => call.argv[0] === "network")!.argv).toEqual([
      "network",
      "create",
      name,
    ]);
    expect(calls.find((call) => call.argv[0] === "run")!.argv).toEqual(
      fake.provider.runArgs(name, "bot-a"),
    );
    const [apply, verify] = firewallCalls(calls);
    expect(apply!.argv).toEqual([
      "exec",
      "--uid",
      "0",
      "--gid",
      "0",
      "--workdir",
      "/",
      "--interactive",
      name,
      "nft",
      "-f",
      "-",
    ]);
    expect(apply!.stdin).toBe(localVmFirewall("192.168.70.1"));
    expect(verify!.argv).toEqual([
      "exec",
      "--uid",
      "0",
      "--gid",
      "0",
      "--workdir",
      "/",
      name,
      "nft",
      "list",
      "table",
      "inet",
      "rakazo",
    ]);
  });

  it.concurrent("local-vm-lockdown-workdir-0700", async () => {
    const fake = fakeCli({}, false, {}, { homeMode: "0700" });
    const computer = await fake.provider.provision(
      { botId: "bot-a", homePath: "/unused" },
      context,
    );
    expect(computer).toMatchObject({ botId: "bot-a", kind: "local-vm", fresh: true });
    const name = computer.providerRef!;
    const [apply, verify] = firewallCalls(fake.calls());
    expect(apply!.argv).toEqual([
      "exec",
      "--uid",
      "0",
      "--gid",
      "0",
      "--workdir",
      "/",
      "--interactive",
      name,
      "nft",
      "-f",
      "-",
    ]);
    expect(apply!.stdin).toBe(localVmFirewall("192.168.70.1"));
    expect(verify!.argv).toEqual([
      "exec",
      "--uid",
      "0",
      "--gid",
      "0",
      "--workdir",
      "/",
      name,
      "nft",
      "list",
      "table",
      "inet",
      "rakazo",
    ]);
    expect(fake.vms()[name]).toBeTruthy();

    const runCli = (args: string[]) =>
      new Promise<{ status: number | null; stderr: string }>((resolve) => {
        execFile(fake.cli, args, { encoding: "utf8" }, (error, _stdout, stderr) => {
          const code = error && "code" in error && typeof error.code === "number" ? error.code : 0;
          resolve({ status: error ? code : 0, stderr });
        });
      });

    const [denied, inherited, imageUser] = await Promise.all([
      runCli([
        "exec",
        "--uid",
        "0",
        "--gid",
        "0",
        "--workdir",
        "/home/rakazo",
        name,
        "nft",
        "-f",
        "-",
      ]),
      runCli(["exec", "--uid", "0", "--gid", "0", name, "nft", "list", "table", "inet", "rakazo"]),
      runCli(["exec", "--uid", "1000", "--workdir", "/home/rakazo", name, "true"]),
    ]);
    expect(denied.status).toBe(13);
    expect(denied.stderr).toContain("failed to change directory to '/home/rakazo'");
    expect(denied.stderr).toContain('Code=13 "Permission denied"');

    expect(inherited.status).toBe(13);
    expect(inherited.stderr).toContain('Code=13 "Permission denied"');

    expect(imageUser.status).not.toBe(13);
    expect(imageUser.stderr ?? "").not.toContain("Permission denied");
  });

  it.concurrent("locks down a VM when the image home is mode 0755", async () => {
    const fake = fakeCli({}, false, {}, { homeMode: "0755" });
    const computer = await fake.provider.provision(
      { botId: "bot-a", homePath: "/unused" },
      context,
    );
    expect(computer).toMatchObject({ kind: "local-vm", fresh: true });
    const [apply, verify] = firewallCalls(fake.calls());
    for (const argv of [apply!.argv, verify!.argv]) {
      expect(argv.slice(argv.indexOf("--workdir"), argv.indexOf("--workdir") + 2)).toEqual([
        "--workdir",
        "/",
      ]);
    }
    expect(apply!.stdin).toBe(localVmFirewall("192.168.70.1"));
  });

  it.concurrent("removes the VM when a root exec cannot change directory", async () => {
    const chdirDenied =
      "Error: failed to change directory to '/home/rakazo' ... Code=13 \"Permission denied\"";
    const fake = fakeCli({}, false, {}, { rootStartError: chdirDenied });
    const provision = fake.provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
    await expect(provision).rejects.toThrow(
      /could not lock down its network: Error: failed to change directory to '\/home\/rakazo'/,
    );
    await expect(provision).rejects.not.toThrow(/needs a computer image with nft/);
    const name = fake.calls().find((call) => call.argv[0] === "run")!.argv[3];
    expect(fake.vms()).toEqual({});
    expect(fake.calls().map((call) => call.argv.join(" "))).toContain(`network rm ${name}`);
  });

  it.concurrent("re-applies the firewall when reusing a running VM of the same bot", async () => {
    const fake = fakeCli({ "rakazo-old": { botId: "bot-a" } });
    const computer = await fake.provider.provision(
      { botId: "bot-a", homePath: "/unused", providerKind: "local-vm", providerRef: "rakazo-old" },
      context,
    );
    expect(computer).toMatchObject({ providerRef: "rakazo-old", fresh: false });
    expect(firewallCalls(fake.calls())).toHaveLength(2);
    expect(fake.calls().some((call) => call.argv[0] === "run")).toBe(false);
  });

  it.concurrent("removes nothing when it cannot tell who owns a VM", async () => {
    const fake = fakeCli();
    await expect(fake.provider.stop(ref("rakazo-unreadable"))).rejects.toThrow(/inspect failed/);
    expect(fake.calls().some((call) => call.argv[0] === "rm")).toBe(false);
  });

  it.concurrent("refuses a VM that belongs to another bot", async () => {
    const fake = fakeCli({ "rakazo-other": { botId: "bot-b" } });
    await expect(
      fake.provider.provision(
        {
          botId: "bot-a",
          homePath: "/unused",
          providerKind: "local-vm",
          providerRef: "rakazo-other",
        },
        context,
      ),
    ).rejects.toThrow(/belongs to another bot/);
    await expect(fake.provider.stop(ref("rakazo-other"))).rejects.toThrow(/another bot/);
    expect(Object.keys(fake.vms())).toEqual(["rakazo-other"]);
  });

  it.concurrent("removes VMs an earlier start left for the same bot only", async () => {
    const fake = fakeCli({
      "rakazo-orphan": { botId: "bot-a", state: "stopped" },
      "rakazo-other": { botId: "bot-b" },
    });
    const computer = await fake.provider.provision(
      { botId: "bot-a", homePath: "/unused" },
      context,
    );
    expect(Object.keys(fake.vms()).sort()).toEqual([computer.providerRef, "rakazo-other"].sort());
    expect(fake.calls().map((call) => call.argv.join(" "))).toContain("network rm rakazo-orphan");
  });

  it.concurrent("fails closed and removes the VM and network when the image has no nft", async () => {
    const fake = fakeCli({}, true);
    await expect(
      fake.provider.provision({ botId: "bot-a", homePath: "/unused" }, context),
    ).rejects.toThrow(/could not lock down its network; local-vm needs a computer image with nft/);
    const name = fake.calls().find((call) => call.argv[0] === "run")!.argv[3];
    expect(fake.vms()).toEqual({});
    expect(fake.calls().map((call) => call.argv.join(" "))).toContain(`network rm ${name}`);
  });

  describe("with a VM from an earlier start", () => {
    const command = new AppleContainerSandboxProvider().runArgs("rakazo-old", "bot-a");
    const reconnect = (
      fake: ReturnType<typeof fakeCli>,
      options: { resumeOnly?: boolean; signal?: AbortSignal } = {},
    ) =>
      fake.provider.provision(
        {
          botId: "bot-a",
          homePath: "/unused",
          providerKind: "local-vm",
          providerRef: "rakazo-old",
          resumeOnly: options.resumeOnly,
        },
        { ...context, signal: options.signal ?? context.signal },
      );
    const steps = (fake: ReturnType<typeof fakeCli>) =>
      fake.calls().map(({ argv }) => (argv[0] === "exec" ? argv.slice(-4).join(" ") : argv[0]));
    const state = (fake: ReturnType<typeof fakeCli>) =>
      (fake.vms()["rakazo-old"] as { status: { state: string } } | undefined)?.status.state;

    it.concurrent.each([true, false])(
      "starts it again when stopped, behind its firewall (resumeOnly: %s)",
      async (resumeOnly) => {
        const fake = fakeCli({ "rakazo-old": { botId: "bot-a", state: "stopped", command } });
        await expect(reconnect(fake, { resumeOnly })).resolves.toMatchObject({
          providerRef: "rakazo-old",
          fresh: false,
          started: true,
        });
        const taken = steps(fake);
        const loaded = taken.indexOf("list table inet rakazo");
        const released = taken.indexOf("rakazo-old mkdir -p /dev/shm/rakazo-firewall-ready");
        expect(taken.indexOf("start")).toBeGreaterThan(-1);
        expect(loaded).toBeGreaterThan(taken.indexOf("start"));
        expect(released).toBeGreaterThan(loaded);
        expect(taken).not.toContain("rm");
      },
    );

    it.concurrent.each([
      ["its firewall cannot be applied", "running", true, undefined],
      ["it does not start", "stopped", false, "Error: XPC timeout"],
    ])("stops it with its files kept when %s", async (_case, before, nftMissing, startError) => {
      const vms = { "rakazo-old": { botId: "bot-a", state: before, command } };
      const fake = fakeCli(vms, nftMissing, {}, { startError });
      await expect(reconnect(fake)).rejects.toThrow(
        startError ?? /needs a computer image with nft/,
      );
      expect(state(fake)).toBe("stopped");
      expect(steps(fake)).not.toContain("rakazo-old mkdir -p /dev/shm/rakazo-firewall-ready");
    });

    it.concurrent("is not usable until a start has loaded its firewall", async () => {
      const fake = fakeCli({ "rakazo-old": { botId: "bot-a", command } });
      await expect(fake.provider.isRunning(ref("rakazo-old"), context)).resolves.toBe(false);
      await reconnect(fake);
      await expect(fake.provider.isRunning(ref("rakazo-old"), context)).resolves.toBe(true);
    });

    it.concurrent("keeps its disk when stopped without a save", async () => {
      const fake = fakeCli({ "rakazo-old": { botId: "bot-a", command } });
      await fake.provider.stop(ref("rakazo-old"), context, { keepUnsaved: true });
      expect(state(fake)).toBe("stopped");
      await expect(
        fake.provider.stop(ref("rakazo-old", "bot-b"), context, { keepUnsaved: true }),
      ).rejects.toThrow(/another bot/);
    });

    it.concurrent.each(["running", "stopped"])(
      "leaves it %s when the start is cancelled before its firewall is loaded",
      async (before) => {
        const vms = { "rakazo-old": { botId: "bot-a", state: before, command } };
        const fake = fakeCli(vms, false, {}, { nftHangs: true });
        const controller = new AbortController();
        const starting = reconnect(fake, { signal: controller.signal });
        await vi.waitFor(() => expect(firewallCalls(fake.calls())).toHaveLength(1), 10_000);
        controller.abort();
        await expect(starting).rejects.toThrow();
        expect(state(fake)).toBe(before);
        await expect(fake.provider.isStopped(ref("rakazo-old"), context)).resolves.toBe(
          before === "stopped",
        );
      },
    );

    it.concurrent("does not take a failed check for its firewall as a stopped VM", async () => {
      const probeError = "Error: XPC timeout";
      const vms = { "rakazo-old": { botId: "bot-a", command } };
      const fake = fakeCli(vms, false, {}, { probeError });
      await expect(fake.provider.isRunning(ref("rakazo-old"), context)).rejects.toThrow(probeError);
    });

    it.concurrent("replaces a stopped one that would not wait for its firewall", async () => {
      const fake = fakeCli({ "rakazo-old": { botId: "bot-a", state: "stopped" } });
      const computer = await reconnect(fake);
      expect(computer.fresh).toBe(true);
      expect(Object.keys(fake.vms())).toEqual([computer.providerRef]);
      expect(steps(fake)).not.toContain("start");
    });

    it.concurrent.each([
      ["it is missing", undefined, "rakazo-old"],
      ["it cannot be started again", "stopped", "rakazo-old"],
      ["its reference is unknown", "running", undefined],
    ])("reports the only copy gone and removes nothing when %s", async (_case, before, known) => {
      const fake = fakeCli(before ? { "rakazo-old": { botId: "bot-a", state: before } } : {});
      await expect(
        fake.provider.provision(
          {
            botId: "bot-a",
            homePath: "/unused",
            providerKind: "local-vm",
            providerRef: known,
            resumeOnly: true,
          },
          context,
        ),
      ).rejects.toSatisfy(isSandboxGoneError);
      expect(state(fake)).toBe(before);
      expect(steps(fake)).not.toContain("run");
    });

    it.each(["running", "stopped"])(
      "leaves it %s when its screen never comes up",
      async (before) => {
        const fake = fakeCli({ "rakazo-old": { botId: "bot-a", state: before, command } });
        const probe = vi.spyOn(ExecComputer.prototype, "run");
        probe.mockResolvedValue({ code: 1, stdout: "", stderr: "" });
        const now = vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(5_000);
        try {
          await expect(reconnect(fake)).rejects.toBeInstanceOf(SandboxUnavailableError);
          expect(state(fake)).toBe(before);
        } finally {
          now.mockRestore();
          probe.mockRestore();
        }
      },
    );
  });

  describe.concurrent("host memory check", () => {
    const GiB = 1024 ** 3;
    const firewallVM = {
      botId: "bot-a",
      state: "stopped",
      command: new AppleContainerSandboxProvider().runArgs("rakazo-old", "bot-a"),
      memoryInBytes: 2 * GiB,
    };
    const lifecycleCalls = (calls: { argv: string[] }[]) =>
      calls.filter(({ argv }) => ["run", "start", "rm", "network"].includes(argv[0]!));

    it("refuses a new VM when other bot computers leave no room, and removes nothing", async () => {
      const fake = fakeCli(
        {
          "rakazo-other": { botId: "bot-b", memoryInBytes: 2 * GiB },
          "rakazo-old-release": { botId: "bot-a", state: "stopped" },
          "rakazo-orphan": { botId: "bot-a" },
        },
        false,
        {},
        { hostMemoryBytes: 4 * GiB },
      );
      await expect(
        fake.provider.provision(
          {
            botId: "bot-a",
            homePath: "/unused",
            providerKind: "local-vm",
            providerRef: "rakazo-old-release",
          },
          context,
        ),
      ).rejects.toBeInstanceOf(SandboxMemoryFullError);
      expect(lifecycleCalls(fake.calls())).toEqual([]);
    });

    it.concurrent("counts the size chosen for the computer, not the default", async () => {
      const fake = fakeCli(
        { "rakazo-other": { botId: "bot-b", memoryInBytes: 2 * GiB } },
        false,
        {},
        { hostMemoryBytes: 8 * GiB },
      );
      const start = (memoryGb: number | null) =>
        fake.provider.provision(
          { botId: "bot-a", homePath: "/unused", localSize: { memoryGb, cpus: null } },
          context,
        );
      await expect(start(6)).rejects.toBeInstanceOf(SandboxMemoryFullError);
      await expect(start(null)).resolves.toMatchObject({ fresh: true });
    });

    it("refuses to start a stopped VM when other bot computers leave no room", async () => {
      const fake = fakeCli(
        {
          "rakazo-old": firewallVM,
          "rakazo-other": { botId: "bot-b", memoryInBytes: 2 * GiB },
        },
        false,
        {},
        { hostMemoryBytes: 4 * GiB },
      );
      await expect(
        fake.provider.provision(
          {
            botId: "bot-a",
            homePath: "/unused",
            providerKind: "local-vm",
            providerRef: "rakazo-old",
          },
          context,
        ),
      ).rejects.toBeInstanceOf(SandboxMemoryFullError);
      expect(lifecycleCalls(fake.calls())).toEqual([]);
      expect((fake.vms()["rakazo-old"] as { status: { state: string } }).status.state).toBe(
        "stopped",
      );
    });

    it("allows a VM when the others leave room", async () => {
      const fake = fakeCli(
        { "rakazo-other": { botId: "bot-b", memoryInBytes: 2 * GiB } },
        false,
        {},
        { hostMemoryBytes: 8 * GiB },
      );
      await expect(
        fake.provider.provision({ botId: "bot-a", homePath: "/unused" }, context),
      ).resolves.toMatchObject({ botId: "bot-a", fresh: true });
    });

    it("allows a VM as large as the host when no other bot computer is running", async () => {
      const fake = fakeCli(
        { "rakazo-unlabelled": { memoryInBytes: 2 * GiB } },
        false,
        {},
        { hostMemoryBytes: 2 * GiB },
      );
      await expect(
        fake.provider.provision({ botId: "bot-a", homePath: "/unused" }, context),
      ).resolves.toMatchObject({ botId: "bot-a", fresh: true });
    });

    it("refuses a second concurrent start when only one fits", async () => {
      const gateDir = mkdtempSync(path.join(tmpdir(), "rakazo-run-gate-"));
      const gate = path.join(gateDir, "go");
      const fake = fakeCli({}, false, {}, { hostMemoryBytes: 4 * GiB, runGate: gate });
      const first = fake.provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
      try {
        await vi.waitFor(
          () => expect(fake.calls().some(({ argv }) => argv[0] === "run")).toBe(true),
          10_000,
        );
        await expect(
          fake.provider.provision({ botId: "bot-b", homePath: "/unused" }, context),
        ).rejects.toBeInstanceOf(SandboxMemoryFullError);
        writeFileSync(gate, "");
        await expect(first).resolves.toMatchObject({ botId: "bot-a", fresh: true });
      } finally {
        writeFileSync(gate, "");
        await first.catch(() => {});
        rmSync(gateDir, { recursive: true, force: true });
      }
    });

    it("reconnects a running VM regardless of memory", async () => {
      const fake = fakeCli(
        {
          "rakazo-old": { ...firewallVM, state: "running" },
          "rakazo-other": { botId: "bot-b", memoryInBytes: 2 * GiB },
        },
        false,
        {},
        { hostMemoryBytes: 2 * GiB },
      );
      await expect(
        fake.provider.provision(
          {
            botId: "bot-a",
            homePath: "/unused",
            providerKind: "local-vm",
            providerRef: "rakazo-old",
          },
          context,
        ),
      ).resolves.toMatchObject({ providerRef: "rakazo-old", fresh: false });
      expect(fake.calls().some(({ argv }) => argv[0] === "ls")).toBe(false);
    });

    it("allows a start when the VM listing fails", async () => {
      const fake = fakeCli({}, false, {}, { lsError: "Error: XPC timeout" });
      await expect(
        fake.provider.provision({ botId: "bot-a", homePath: "/unused" }, context),
      ).resolves.toMatchObject({ botId: "bot-a", fresh: true });
    });

    it("releases the reservation after a failed start", async () => {
      const fake = fakeCli(
        { "rakazo-old": firewallVM },
        false,
        {},
        { hostMemoryBytes: 4 * GiB, startError: "Error: XPC timeout" },
      );
      await expect(
        fake.provider.provision(
          {
            botId: "bot-a",
            homePath: "/unused",
            providerKind: "local-vm",
            providerRef: "rakazo-old",
          },
          context,
        ),
      ).rejects.toThrow("Error: XPC timeout");
      await expect(
        fake.provider.provision({ botId: "bot-b", homePath: "/unused" }, context),
      ).resolves.toMatchObject({ botId: "bot-b", fresh: true });
    });
  });

  it.concurrent("streams output and the exit code, and passes stdin", async () => {
    const fake = fakeCli({ "rakazo-1": { botId: "bot-a" } });
    const events = await collect(
      fake.provider.execute(ref("rakazo-1"), { argv: ["printf", "hello"] }, context),
    );
    expect(events).toEqual([
      { type: "stdout", data: "out:hello" },
      { type: "stderr", data: "err" },
      { type: "exit", code: 7 },
    ]);
    const exec = fake.calls().at(-1)!.argv;
    expect(exec.slice(0, 8)).toEqual([
      "exec",
      "--interactive",
      "--uid",
      "1000",
      "--gid",
      "1000",
      "--workdir",
      "/home/rakazo",
    ]);
    expect(exec.slice(exec.indexOf("rakazo-1"), exec.indexOf("rakazo-1") + 4)).toEqual([
      "rakazo-1",
      "setpriv",
      "--no-new-privs",
      "--",
    ]);

    await fake.provider.writeFile(
      ref("rakazo-1"),
      { path: "notes.txt", content: new TextEncoder().encode("secret notes") },
      context,
    );
    expect(fake.calls().at(-1)!.stdin).toBe("secret notes");
  });

  it.concurrent("pauses the container pipe while the reader is behind", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rakazo-exec-pressure-"));
    const countPath = path.join(dir, "count");
    const cli = path.join(dir, "container");
    const chunkBytes = 1024 * 1024;
    writeFileSync(
      cli,
      `#!/usr/bin/env node
const fs = require("node:fs");
const countPath = ${JSON.stringify(countPath)};
process.stdout.on("error", () => {});
const chunk = Buffer.alloc(${chunkBytes}, 97);
let written = 0;
function write() {
  while (written < 64) {
    const ok = process.stdout.write(chunk);
    written += 1;
    fs.writeFileSync(countPath, String(written));
    if (!ok) {
      process.stdout.once("drain", write);
      return;
    }
  }
  process.exit(0);
}
write();
`,
    );
    chmodSync(cli, 0o755);
    const provider = new AppleContainerSandboxProvider({
      cli,
      computerImage: "computer:test",
    });
    const gate = deferred();
    let bytes = 0;
    let exit = -1;
    const consuming = (async () => {
      let stalled = false;
      for await (const event of provider.execute(ref("vm"), { argv: ["tar"] }, context)) {
        if (event.type === "exit") exit = event.code;
        if (event.type !== "stdout") continue;
        bytes += event.data.length;
        expect(event.data.charCodeAt(0)).toBe(97);
        if (!stalled) {
          stalled = true;
          await gate.promise;
        }
      }
    })();
    const count = () => Number(readFileSync(countPath, "utf8"));
    try {
      await vi.waitFor(
        () => {
          expect(count()).toBeGreaterThanOrEqual(8);
          expect(count()).toBeLessThan(16);
        },
        { timeout: 10_000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(count()).toBeLessThan(16);
    } finally {
      gate.resolve();
      await consuming;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(bytes).toBe(64 * chunkBytes);
    expect(exit).toBe(0);
  });

  it.concurrent("ends an aborted command with exit 130", async () => {
    const fake = fakeCli({ "rakazo-1": { botId: "bot-a" } });
    const controller = new AbortController();
    const running = collect(
      fake.provider.execute(
        ref("rakazo-1"),
        { argv: ["sleep", "30"] },
        { ...context, signal: controller.signal },
      ),
    );
    await vi.waitFor(() => expect(fake.calls()).toHaveLength(1), 10_000);
    controller.abort();
    expect((await running).at(-1)).toEqual({ type: "exit", code: 130 });
  });

  it.concurrent("refuses a file over a read's size limit by type and returns one at the limit", async () => {
    const content = new TextEncoder().encode("portable");
    const fake = fakeCli({ "rakazo-1": { botId: "bot-a" } }, false, {
      "/home/rakazo/notes/result.txt": content,
    });
    await assertSandboxReadLimit(fake.provider, ref("rakazo-1"), context, {
      path: "notes/result.txt",
      content,
    });
  });

  it.concurrent.each(["stop", "destroy"] as const)(
    "rejects when rm fails and the VM is still there (%s)",
    async (action) => {
      const fake = fakeCli(
        { "rakazo-1": { botId: "bot-a" } },
        false,
        {},
        { rmError: "Error: failed to remove VM" },
      );
      await expect(fake.provider[action](ref("rakazo-1"))).rejects.toThrow(
        "container rm failed: Error: failed to remove VM",
      );
      expect(Object.keys(fake.vms())).toEqual(["rakazo-1"]);
      expect(fake.calls().map((call) => call.argv.join(" "))).toContain("network rm rakazo-1");
    },
  );

  it.concurrent("stops a VM that is already gone", async () => {
    const fake = fakeCli();
    await expect(fake.provider.stop(ref("rakazo-1"))).resolves.toBeUndefined();
    expect(fake.calls().map((call) => call.argv.join(" "))).toContain("network rm rakazo-1");
  });

  it.concurrent("removes the VM and its network when stopped", async () => {
    const fake = fakeCli({ "rakazo-1": { botId: "bot-a" } });
    await fake.provider.stop(ref("rakazo-1"));
    expect(fake.vms()).toEqual({});
    expect(fake.calls().map((call) => call.argv.join(" "))).toEqual(
      expect.arrayContaining(["rm --force rakazo-1", "network rm rakazo-1"]),
    );
    expect(await fake.provider.isRunning(ref("rakazo-1"), context)).toBe(false);
  });

  it.each(["exit", "throw"])(
    "reports an unavailable computer and removes the VM and network when readiness probes %s",
    async (failure) => {
      const fake = fakeCli();
      const probe = vi.spyOn(ExecComputer.prototype, "run");
      if (failure === "throw") probe.mockRejectedValue(new Error("screen gateway unreachable"));
      else probe.mockResolvedValue({ code: 1, stdout: "", stderr: "" });
      // Expire the existing fake provider's deadline without a real wait.
      const now = vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(5_000);
      try {
        const provision = fake.provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
        await expect(provision).rejects.toBeInstanceOf(SandboxUnavailableError);
        const name = fake.calls().find((call) => call.argv[0] === "run")!.argv[3];
        await expect(provision).rejects.toMatchObject({
          cause: new Error(`VM computer ${name} did not become ready within 5000 ms`),
        });
        expect(probe).toHaveBeenCalledOnce();
        expect(fake.vms()).toEqual({});
        expect(fake.calls().map((call) => call.argv.join(" "))).toEqual(
          expect.arrayContaining([`rm --force ${name}`, `network rm ${name}`]),
        );
      } finally {
        now.mockRestore();
        probe.mockRestore();
      }
    },
  );
});

// Opt-in: needs Apple silicon, macOS 26 and a started `container` system service.
describe.runIf(process.env.VERIFY_LOCAL_VM === "1")("AppleContainerSandboxProvider (live)", () => {
  it(
    "runs a locked-down computer, its desktop and workspace contract, then removes it",
    async () => {
      const provider = new AppleContainerSandboxProvider({
        cli: process.env.LOCAL_VM_CLI,
        computerImage: process.env.LOCAL_VM_COMPUTER_IMAGE,
      });
      const computer = await provisionPrepared(
        provider,
        { botId: "live-bot", homePath: "/unused" },
        { ...context, botId: "live-bot" },
      );
      try {
        expect(await provider.isRunning(computer, context)).toBe(true);
        await assertSandboxWorkspaceContract(provider, computer, context);

        const observation = await provider.observe(computer, { ...context, botId: "live-bot" });
        expect(observation.width).toBeGreaterThan(0);
        if (process.env.LOCAL_VM_SCREENSHOT) {
          writeFileSync(process.env.LOCAL_VM_SCREENSHOT, observation.image);
        }
        const screen = await provider.connectScreen(
          computer,
          { view: "stream" },
          { ...context, botId: "live-bot" },
        );
        expect(screen.url).toMatch(/^http:\/\/\d+\.\d+\.\d+\.\d+:\d+\/embed\.html/);
        const page = await fetch(screen.url!.split("?")[0]!);
        expect(page.ok).toBe(true);
        await screen.close();

        const [record] = JSON.parse(
          execFileSync(
            process.env.LOCAL_VM_CLI || "container",
            ["inspect", computer.providerRef!],
            {
              encoding: "utf8",
            },
          ),
        );
        const gateway: string = record.status.networks[0].ipv4Gateway;
        const lanRouter = execFileSync("route", ["-n", "get", "default"], {
          encoding: "utf8",
        }).match(/gateway: (\S+)/)?.[1];
        const listener = createServer((socket) => socket.end("leak")).listen(0, "0.0.0.0");
        await new Promise((resolve) => listener.once("listening", resolve));
        const hostPort = (listener.address() as { port: number }).port;
        const run = async (script: string) => {
          const events = await collect(
            provider.execute(
              computer,
              { argv: ["bash", "-c", script], timeoutMs: 30_000 },
              context,
            ),
          );
          return events.find((event) => event.type === "exit")?.code;
        };
        try {
          expect(await run("/usr/sbin/nft flush ruleset")).not.toBe(0);
          expect(await run("curl -fsS -o /dev/null --max-time 15 https://example.com")).toBe(0);
          expect(await run(`curl -sS --max-time 5 http://${gateway}:${hostPort}/`)).not.toBe(0);
          if (lanRouter) {
            expect(await run(`curl -sS --max-time 5 http://${lanRouter}/`)).not.toBe(0);
          }
        } finally {
          listener.close();
        }

        const files: string[] = [];
        for await (const file of provider.exportWorkspace(computer, context)) files.push(file.path);
        expect(files.length).toBeGreaterThan(0);
      } finally {
        await provider.stop(computer);
      }
      expect(await provider.isRunning(computer, context)).toBe(false);
    },
    10 * 60_000,
  );
});
