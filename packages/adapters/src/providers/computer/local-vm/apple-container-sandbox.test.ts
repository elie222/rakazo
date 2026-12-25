import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext, ComputerRef, ProcessEvent } from "@rakazo/adapter-kit";
import {
  SandboxDamagedError,
  SandboxProvisionCleanupError,
  SandboxUnavailableError,
} from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecComputer } from "../../../computers/sandbox/exec-computer.js";
import { isSandboxGoneError } from "../../../computers/sandbox/sandbox-errors.js";
import {
  assertSandboxReadLimit,
  assertSandboxWorkspaceContract,
  provisionPrepared,
} from "../../../computers/sandbox/sandbox-test-support.js";
import { ComputerBrowserProvider } from "../../../computers/screens/computer-browser.js";
import { AppleContainerSandboxProvider, localVmFirewall } from "./apple-container-sandbox.js";
import type { FakeExecReply } from "./apple-container-sandbox.test-support.js";
import { fakeCli, removeFakeClis } from "./apple-container-sandbox.test-support.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

afterEach(() => {
  removeFakeClis();
});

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

/** A fake CLI whose setup exec and workspace probe answer deterministically. */
function prepareCli(prepare: FakeExecReply, probe: FakeExecReply) {
  return fakeCli(
    {},
    false,
    {},
    {
      execReplies: [
        { match: "mkdir -p --", reply: prepare },
        { match: "test -w .", reply: probe },
      ],
    },
  );
}

describe("AppleContainerSandboxProvider", () => {
  it("exposes page tools and sends saved login fills to the screen helper on stdin", async () => {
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

  it("starts the image command as the image user without privilege escalation", () => {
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

  it("renders a firewall that only lets the gateway serve DNS and reach the screens", () => {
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

  it("provisions a VM on its own network and locks it down as root", async () => {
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

  it("local-vm-lockdown-workdir-0700", async () => {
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

    const denied = spawnSync(
      fake.cli,
      ["exec", "--uid", "0", "--gid", "0", "--workdir", "/home/rakazo", name, "nft", "-f", "-"],
      { encoding: "utf8" },
    );
    expect(denied.status).toBe(13);
    expect(denied.stderr).toContain("failed to change directory to '/home/rakazo'");
    expect(denied.stderr).toContain('Code=13 "Permission denied"');

    const inherited = spawnSync(
      fake.cli,
      ["exec", "--uid", "0", "--gid", "0", name, "nft", "list", "table", "inet", "rakazo"],
      { encoding: "utf8" },
    );
    expect(inherited.status).toBe(13);
    expect(inherited.stderr).toContain('Code=13 "Permission denied"');

    const imageUser = spawnSync(
      fake.cli,
      ["exec", "--uid", "1000", "--workdir", "/home/rakazo", name, "true"],
      { encoding: "utf8" },
    );
    expect(imageUser.status).not.toBe(13);
    expect(imageUser.stderr ?? "").not.toContain("Permission denied");
  });

  it("locks down a VM when the image home is mode 0755", async () => {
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

  it("removes the VM when a root exec cannot change directory", async () => {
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

  it("applies per-provision local sizing without changing the provider's environment values", async () => {
    const fake = fakeCli();
    const provider = new AppleContainerSandboxProvider({
      cli: fake.cli,
      computerImage: "computer:test",
      cpus: "3",
      memory: "3g",
      readyTimeoutMs: 5_000,
    });
    await provider.provision(
      {
        botId: "bot-a",
        homePath: "/unused",
        localResources: { cpus: 8, memoryGb: 6 },
      },
      context,
    );
    await provider.provision({ botId: "bot-b", homePath: "/unused" }, context);
    const runs = fake.calls().filter((call) => call.argv[0] === "run");
    const option = (argv: string[], name: string) => argv[argv.indexOf(name) + 1];
    expect(runs).toHaveLength(2);
    expect(option(runs[0]!.argv, "--cpus")).toBe("8");
    expect(option(runs[0]!.argv, "--memory")).toBe("6g");
    expect(option(runs[1]!.argv, "--cpus")).toBe("3");
    expect(option(runs[1]!.argv, "--memory")).toBe("3g");
  });

  it("keeps the superclass descriptor and exposes the environment's default sizing", () => {
    const defaultProvider = new AppleContainerSandboxProvider();
    expect(defaultProvider.describe().capabilities.localSizing).toEqual({ memoryGb: 2, cpus: 2 });

    const configured = new AppleContainerSandboxProvider({ memory: "6g", cpus: "4" });
    expect(configured.describe().capabilities.localSizing).toEqual({ memoryGb: 6, cpus: 4 });
  });

  it("reports a failed setup as damage only when the workspace probe says it is unwritable", async () => {
    const fake = prepareCli(
      {
        code: 1,
        stderr: "mkdir: cannot create directory '/home/rakazo': Permission denied\n",
      },
      { code: 0, stdout: "unwritable\n" },
    );

    const failure = await fake.provider
      .prepare(ref("rakazo-1"), context)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SandboxDamagedError);
    expect(failure).toMatchObject({
      cause: { message: expect.stringContaining("Permission denied") },
    });
    const calls = fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.argv).toEqual(
      expect.arrayContaining(["--uid", "1000", "--workdir", "/home/rakazo"]),
    );
  });

  it.each([
    [
      "the workspace is writable",
      { code: 1, stderr: "computer image is missing required desktop tools: scrot\n" },
      { code: 0, stdout: "" },
    ],
    [
      "the probe cannot run",
      { code: 1, stderr: "exec failed: container is not running\n" },
      { code: 1, stderr: "container is not running" },
    ],
    [
      "the probe times out after printing unwritable",
      { code: 1, stderr: "setup interrupted\n" },
      { code: 124, stdout: "unwritable\n", stderr: "command timed out\n" },
    ],
  ])("keeps a failed setup ordinary when %s", async (_name, prepareReply, probeReply) => {
    const fake = prepareCli(prepareReply, probeReply);

    const failure = await fake.provider
      .prepare(ref("rakazo-1"), context)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SandboxDamagedError);
    expect(failure).toMatchObject({ message: prepareReply.stderr });
    expect(fake.calls()).toHaveLength(2);
  });

  it("probes the workspace when setup succeeds and reports it as damage if unwritable", async () => {
    const fake = prepareCli({ code: 0 }, { code: 0, stdout: "unwritable\n" });

    const failure = await fake.provider
      .prepare(ref("rakazo-1"), context)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SandboxDamagedError);
    const calls = fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.argv).toEqual(
      expect.arrayContaining(["--uid", "1000", "--workdir", "/home/rakazo"]),
    );
  });

  it.each([
    ["the workspace is writable", { code: 0, stdout: "" }],
    ["the probe cannot run", { code: 1, stderr: "container is not running" }],
    [
      "the probe times out after printing unwritable",
      { code: 124, stdout: "unwritable\n", stderr: "command timed out\n" },
    ],
  ])("leaves a successful setup healthy when %s", async (_name, probeReply) => {
    const fake = prepareCli({ code: 0 }, probeReply);

    await expect(fake.provider.prepare(ref("rakazo-1"), context)).resolves.toBeUndefined();
    expect(fake.calls()).toHaveLength(2);
  });

  it("preserves caller cancellation during setup without reporting damage", async () => {
    const fake = prepareCli({ code: 0, hang: true }, { code: 0, stdout: "unwritable\n" });
    const controller = new AbortController();
    const stopped = new Error("stopped");
    // Cancel only after the child has logged setup, even when spawning the CLI is slow.
    const watcher = watch(path.dirname(fake.cli), () => {
      if (fake.calls().length === 1) controller.abort(stopped);
    });
    try {
      const preparing = fake.provider.prepare(ref("rakazo-1"), {
        ...context,
        signal: controller.signal,
      });
      await expect(preparing).rejects.toBe(stopped);
      expect(fake.calls()).toHaveLength(1);
    } finally {
      watcher.close();
    }
  });

  it("keeps a running VM unchanged when its local sizing changes", async () => {
    const fake = fakeCli({ "rakazo-old": { botId: "bot-a" } });
    const before = fake.vms()["rakazo-old"];
    const beforeLocalVmCreate = vi.fn(async () => {});
    const computer = await fake.provider.provision(
      {
        botId: "bot-a",
        homePath: "/unused",
        providerKind: "local-vm",
        providerRef: "rakazo-old",
        localResources: { cpus: 8, memoryGb: 8 },
        beforeLocalVmCreate,
      },
      context,
    );
    expect(computer).toMatchObject({ providerRef: "rakazo-old", fresh: false });
    expect(beforeLocalVmCreate).not.toHaveBeenCalled();
    expect(fake.calls().some((call) => call.argv[0] === "run")).toBe(false);
    expect(fake.vms()["rakazo-old"]).toMatchObject(before as object);
  });

  it("re-applies the firewall when reusing a running VM of the same bot", async () => {
    const fake = fakeCli({ "rakazo-old": { botId: "bot-a" } });
    const computer = await fake.provider.provision(
      { botId: "bot-a", homePath: "/unused", providerKind: "local-vm", providerRef: "rakazo-old" },
      context,
    );
    expect(computer).toMatchObject({ providerRef: "rakazo-old", fresh: false });
    expect(firewallCalls(fake.calls())).toHaveLength(2);
    expect(fake.calls().some((call) => call.argv[0] === "run")).toBe(false);
  });

  it("removes nothing when it cannot tell who owns a VM", async () => {
    const fake = fakeCli();
    await expect(fake.provider.stop(ref("rakazo-unreadable"))).rejects.toThrow(/inspect failed/);
    expect(fake.calls().some((call) => call.argv[0] === "rm")).toBe(false);
  });

  it("refuses a VM that belongs to another bot", async () => {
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

  it("removes VMs an earlier start left for the same bot before asking to create", async () => {
    const fake = fakeCli({
      "rakazo-orphan": { botId: "bot-a", state: "stopped" },
      "rakazo-other": { botId: "bot-b" },
    });
    const beforeLocalVmCreate = vi.fn(async () => {
      expect(Object.keys(fake.vms())).toEqual(["rakazo-other"]);
    });
    const computer = await fake.provider.provision(
      { botId: "bot-a", homePath: "/unused", beforeLocalVmCreate },
      context,
    );
    expect(beforeLocalVmCreate).toHaveBeenCalledTimes(1);
    expect(Object.keys(fake.vms()).sort()).toEqual([computer.providerRef, "rakazo-other"].sort());
    expect(fake.calls().map((call) => call.argv.join(" "))).toContain("network rm rakazo-orphan");
  });

  const rmFailure = { stderr: "Error: container busy" };

  it("does not ask to create when listing prior VMs fails", async () => {
    const fake = fakeCli({}, false, {}, { lsFailure: "Error: XPC connection interrupted" });
    const beforeLocalVmCreate = vi.fn(async () => {});
    await expect(
      fake.provider.provision(
        { botId: "bot-a", homePath: "/unused", beforeLocalVmCreate },
        context,
      ),
    ).rejects.toThrow(/container ls failed: Error: XPC connection interrupted/);
    expect(beforeLocalVmCreate).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "blocks creation if an old VM cannot be removed (recorded: %s)",
    async (recorded) => {
      const fake = fakeCli(
        {
          "rakazo-old": { botId: "bot-a", state: "stopped" },
          "rakazo-other": { botId: "bot-b" },
        },
        false,
        {},
        { rmFailure },
      );
      const beforeLocalVmCreate = vi.fn(async () => {});
      await expect(
        fake.provider.provision(
          {
            botId: "bot-a",
            homePath: "/unused",
            ...(recorded ? { providerKind: "local-vm", providerRef: "rakazo-old" } : {}),
            beforeLocalVmCreate,
          },
          context,
        ),
      ).rejects.toThrow(/container rm failed: Error: container busy/);
      expect(beforeLocalVmCreate).not.toHaveBeenCalled();
      expect(fake.calls().some((call) => call.argv[0] === "run")).toBe(false);
      expect(Object.keys(fake.vms()).sort()).toEqual(["rakazo-old", "rakazo-other"]);
      expect(
        fake
          .calls()
          .filter((call) => call.argv[0] === "rm")
          .map((call) => call.argv[2]),
      ).toEqual(["rakazo-old"]);
    },
  );

  it.each([true, false])(
    "reports the surviving VM when lockdown and cleanup fail (fresh: %s)",
    async (fresh) => {
      const fake = fakeCli(
        fresh ? {} : { "rakazo-old": { botId: "bot-a" } },
        true,
        {},
        fresh ? { rmFailure } : { stopError: "Error: container busy" },
      );
      const failure = await fake.provider
        .provision(
          {
            botId: "bot-a",
            homePath: "/unused",
            ...(fresh ? {} : { providerKind: "local-vm", providerRef: "rakazo-old" }),
          },
          context,
        )
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SandboxProvisionCleanupError);
      const names = Object.keys(fake.vms());
      expect(names).toHaveLength(1);
      expect(failure).toMatchObject({
        ref: { ...ref(names[0]!), fresh },
        errors: [
          expect.objectContaining({
            message: expect.stringMatching(/needs a computer image with nft/),
          }),
          expect.objectContaining({
            message: `container ${fresh ? "rm" : "stop"} failed: Error: container busy`,
          }),
        ],
      });
    },
  );

  it.each([true, false])(
    "keeps the original's disk and creates nothing when only it may resume (exists: %s)",
    async (exists) => {
      const original = { "rakazo-old": { botId: "bot-a", state: "stopped" } };
      const fake = fakeCli({
        ...(exists ? original : {}),
        "rakazo-orphan": { botId: "bot-a", state: "stopped" },
      });
      await expect(
        fake.provider.provision(
          {
            botId: "bot-a",
            homePath: "/unused",
            providerKind: "local-vm",
            providerRef: "rakazo-old",
            resumeOnly: true,
          },
          context,
        ),
      ).rejects.toMatchObject({ name: "SandboxNotFoundError" });
      expect(Object.keys(fake.vms())).toEqual(exists ? ["rakazo-old"] : []);
      expect(fake.calls().some((call) => call.argv[0] === "run")).toBe(false);
    },
  );

  it("refuses to replace a missing VM when the capacity check fails", async () => {
    const fake = fakeCli();
    const beforeLocalVmCreate = vi.fn(async () => {
      throw new Error("not enough memory");
    });
    await expect(
      fake.provider.provision(
        {
          botId: "bot-a",
          homePath: "/unused",
          providerKind: "local-vm",
          providerRef: "rakazo-missing",
          beforeLocalVmCreate,
        },
        context,
      ),
    ).rejects.toThrow(/not enough memory/);
    expect(beforeLocalVmCreate).toHaveBeenCalledTimes(1);
    expect(fake.vms()).toEqual({});
    expect(fake.calls().map((call) => call.argv[0])).toEqual(["inspect", "ls"]);
  });

  it("fails closed and removes the VM and network when the image has no nft", async () => {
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

    it.each([true, false])(
      "starts it again when stopped, behind its firewall (resumeOnly: %s)",
      async (resumeOnly) => {
        const vms = { "rakazo-old": { botId: "bot-a", state: "stopped", command, memoryGb: 8 } };
        const fake = fakeCli(vms);
        await expect(reconnect(fake, { resumeOnly })).resolves.toMatchObject({
          providerRef: "rakazo-old",
          fresh: false,
          started: true,
          memoryGb: 8,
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

    it.each([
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

    it("leaves it stopped when its own memory does not fit", async () => {
      const vms = { "rakazo-old": { botId: "bot-a", state: "stopped", command, memoryGb: 8 } };
      const fake = fakeCli(vms);
      const beforeLocalVmRestart = vi.fn().mockRejectedValue(new Error("not enough memory"));
      await expect(
        fake.provider.provision(
          {
            botId: "bot-a",
            homePath: "/unused",
            providerKind: "local-vm",
            providerRef: "rakazo-old",
            beforeLocalVmRestart,
          },
          context,
        ),
      ).rejects.toThrow("not enough memory");
      expect(beforeLocalVmRestart).toHaveBeenCalledExactlyOnceWith(8);
      expect(steps(fake)).toEqual(["inspect"]);
      expect(state(fake)).toBe("stopped");
    });

    it("is not usable until a start has loaded its firewall", async () => {
      const fake = fakeCli({ "rakazo-old": { botId: "bot-a", command } });
      await expect(fake.provider.isRunning(ref("rakazo-old"), context)).resolves.toBe(false);
      await reconnect(fake);
      await expect(fake.provider.isRunning(ref("rakazo-old"), context)).resolves.toBe(true);
    });

    it("keeps its disk when stopped without a save", async () => {
      const fake = fakeCli({ "rakazo-old": { botId: "bot-a", command } });
      await fake.provider.stop(ref("rakazo-old"), context, { keepUnsaved: true });
      expect(state(fake)).toBe("stopped");
      await expect(
        fake.provider.stop(ref("rakazo-old", "bot-b"), context, { keepUnsaved: true }),
      ).rejects.toThrow(/another bot/);
    });

    it.each(["running", "stopped"])(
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

    it("does not take a failed check for its firewall as a stopped VM", async () => {
      const probeError = "Error: XPC timeout";
      const vms = { "rakazo-old": { botId: "bot-a", command } };
      const fake = fakeCli(vms, false, {}, { probeError });
      await expect(fake.provider.isRunning(ref("rakazo-old"), context)).rejects.toThrow(probeError);
    });

    it("replaces a stopped one that would not wait for its firewall", async () => {
      const fake = fakeCli({ "rakazo-old": { botId: "bot-a", state: "stopped" } });
      const computer = await reconnect(fake);
      expect(computer.fresh).toBe(true);
      expect(Object.keys(fake.vms())).toEqual([computer.providerRef]);
      expect(steps(fake)).not.toContain("start");
    });

    it.each([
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
  });

  it("streams output and the exit code, and passes stdin", async () => {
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

  it("pauses the container pipe while the reader is behind", async () => {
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

  it("ends an aborted command with exit 130", async () => {
    const fake = fakeCli({ "rakazo-1": { botId: "bot-a" } });
    const controller = new AbortController();
    const running = collect(
      fake.provider.execute(
        ref("rakazo-1"),
        { argv: ["sleep", "30"] },
        { ...context, signal: controller.signal },
      ),
    );
    setTimeout(() => controller.abort(), 300);
    expect((await running).at(-1)).toEqual({ type: "exit", code: 130 });
  });

  it("refuses a file over a read's size limit by type and returns one at the limit", async () => {
    const content = new TextEncoder().encode("portable");
    const fake = fakeCli({ "rakazo-1": { botId: "bot-a" } }, false, {
      "/home/rakazo/notes/result.txt": content,
    });
    await assertSandboxReadLimit(fake.provider, ref("rakazo-1"), context, {
      path: "notes/result.txt",
      content,
    });
  });

  it("stops a VM that is already gone", async () => {
    const fake = fakeCli();
    await expect(fake.provider.stop(ref("rakazo-1"))).resolves.toBeUndefined();
    expect(fake.calls().map((call) => call.argv.join(" "))).toContain("network rm rakazo-1");
  });

  it("removes the VM and its network when stopped", async () => {
    const fake = fakeCli({ "rakazo-1": { botId: "bot-a" } });
    await fake.provider.stop(ref("rakazo-1"));
    expect(fake.vms()).toEqual({});
    expect(fake.calls().map((call) => call.argv.join(" "))).toEqual([
      "inspect rakazo-1",
      "rm --force rakazo-1",
      "network rm rakazo-1",
      "ls --all --format json",
    ]);
    expect(await fake.provider.isRunning(ref("rakazo-1"), context)).toBe(false);
  });

  it.each([true, false])(
    "fails stop without removing another VM for the same bot (keepUnsaved: %s)",
    async (keepUnsaved) => {
      const fake = fakeCli({
        "rakazo-old": { botId: "bot-a" },
        "rakazo-guest": { botId: "bot-a" },
      });
      await expect(fake.provider.stop(ref("rakazo-old"), context, { keepUnsaved })).rejects.toThrow(
        /VM still exists/,
      );
      expect(Object.keys(fake.vms())).toEqual([
        ...(keepUnsaved ? ["rakazo-old"] : []),
        "rakazo-guest",
      ]);
    },
  );

  it("fails stop when listing remaining VMs fails", async () => {
    const fake = fakeCli(
      { "rakazo-1": { botId: "bot-a" } },
      false,
      {},
      { lsFailure: "Error: XPC connection interrupted" },
    );
    await expect(fake.provider.stop(ref("rakazo-1"))).rejects.toThrow(
      /container ls failed: Error: XPC connection interrupted/,
    );
    expect(fake.vms()).toEqual({});
  });

  it("stops a VM when only another bot's VM remains", async () => {
    const fake = fakeCli({
      "rakazo-1": { botId: "bot-a" },
      "rakazo-other": { botId: "bot-b" },
    });
    await expect(fake.provider.stop(ref("rakazo-1"))).resolves.toBeUndefined();
    expect(Object.keys(fake.vms())).toEqual(["rakazo-other"]);
  });

  it.each(["stop", "destroy"] as const)(
    "reports a failed %s when rm exits non-zero and the VM remains",
    async (operation) => {
      const fake = fakeCli({ "rakazo-1": { botId: "bot-a" } }, false, {}, { rmFailure });
      await expect(fake.provider[operation](ref("rakazo-1"))).rejects.toThrow(
        /container rm failed: Error: container busy/,
      );
      expect(Object.keys(fake.vms())).toEqual(["rakazo-1"]);
      expect(fake.calls().map((call) => call.argv.join(" "))).toEqual([
        "inspect rakazo-1",
        "rm --force rakazo-1",
        "inspect rakazo-1",
        "network rm rakazo-1",
      ]);
    },
  );

  it("treats a failed rm as cleanup when the VM is already gone", async () => {
    const fake = fakeCli(
      {},
      false,
      {},
      {
        rmFailure: { stderr: "Error: container not found: rakazo-missing" },
      },
    );
    await expect(fake.provider.stop(ref("rakazo-missing"))).resolves.toBeUndefined();
    expect(fake.calls().map((call) => call.argv.join(" "))).toEqual([
      "inspect rakazo-missing",
      "rm --force rakazo-missing",
      "inspect rakazo-missing",
      "network rm rakazo-missing",
      "ls --all --format json",
    ]);
  });

  it("reports failed cleanup when the VM cannot be verified after a failed rm", async () => {
    const fake = fakeCli(
      { "rakazo-1": { botId: "bot-a" } },
      false,
      {},
      {
        rmFailure: { ...rmFailure, inspectError: "Error: XPC connection interrupted" },
      },
    );
    await expect(fake.provider.stop(ref("rakazo-1"))).rejects.toThrow(
      /container inspect failed: Error: XPC connection interrupted/,
    );
    expect(Object.keys(fake.vms())).toEqual(["rakazo-1"]);
    expect(fake.calls().map((call) => call.argv.join(" "))).toEqual([
      "inspect rakazo-1",
      "rm --force rakazo-1",
      "inspect rakazo-1",
      "network rm rakazo-1",
    ]);
  });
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
