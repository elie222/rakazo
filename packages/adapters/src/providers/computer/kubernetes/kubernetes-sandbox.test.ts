import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { PassThrough } from "node:stream";
import type { V1Pod } from "@kubernetes/client-node";
import { Exec, KubeConfig } from "@kubernetes/client-node";
import type { AdapterContext, ComputerRef, ProcessEvent } from "@rakazo/adapter-kit";
import { SandboxUnavailableError, SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { shellQuote } from "@rakazo/core/node/desktop-runtime";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { encodeTarEntry, TarReader } from "../../../computers/sandbox/exec-computer.js";
import { isSandboxGoneError } from "../../../computers/sandbox/sandbox-errors.js";
import { settleMachineCleanup } from "../../../computers/sandbox/sandbox-test-support.js";
import { ComputerBrowserProvider } from "../../../computers/screens/computer-browser.js";
import type { KubernetesSandboxSdk } from "./kubernetes-sandbox.js";
import { KubernetesSandboxProvider } from "./kubernetes-sandbox.js";
import { providerFor, readyPod } from "./kubernetes-sandbox.test-support.js";

const TAR_END = Buffer.alloc(1024);

/** Native `AbortSignal.timeout` ignores fake timers. */
function fakeRequestDeadline() {
  return vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("request deadline")), ms);
    return controller.signal;
  });
}

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

const computer: ComputerRef = {
  id: "pod",
  botId: "bot-a",
  kind: "kubernetes",
  providerRef: "pod",
};

const exitedContainer: V1Pod = {
  ...readyPod,
  metadata: { ...readyPod.metadata, uid: "old-pod" },
  status: {
    ...readyPod.status,
    containerStatuses: [
      {
        name: "computer",
        image: "computer",
        imageID: "",
        ready: false,
        restartCount: 0,
        state: { terminated: { exitCode: 137 } },
      },
    ],
  },
};

async function collectEvents(source: AsyncIterable<ProcessEvent>): Promise<ProcessEvent[]> {
  const events: ProcessEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

function successfulExec(stdoutText = "", stderrText = "", code = 0) {
  return vi.fn(async (...args: Parameters<Exec["exec"]>) => {
    const stdout = args[4];
    const stderr = args[5];
    const status = args[8];
    queueMicrotask(() => {
      if (stdoutText) stdout?.write(Buffer.from(stdoutText));
      if (stderrText) stderr?.write(Buffer.from(stderrText));
      status?.({
        status: code === 0 ? "Success" : "Failure",
        details: { causes: [{ reason: "ExitCode", message: String(code) }] },
      });
    });
    return { close: vi.fn(), onclose: null, onerror: null } as unknown as Awaited<
      ReturnType<Exec["exec"]>
    >;
  });
}

describe("KubernetesSandboxProvider", () => {
  describe("when the exec connection is refused", () => {
    class SocketErrorEvent {
      readonly #status: number;
      constructor(status: number) {
        this.#status = status;
      }
      get error() {
        return new Error(`Unexpected server response: ${this.#status}`);
      }
    }

    it("keeps the reason", async () => {
      expect(JSON.stringify(new SocketErrorEvent(503))).toBe("{}");
      const failure = await providerFor({}, vi.fn().mockRejectedValue(new SocketErrorEvent(503)))
        .prepare(computer, context)
        .catch((error: unknown) => error);

      expect(failure).toMatchObject({ message: "Unexpected server response: 503" });
      expect(isSandboxGoneError(failure)).toBe(false);
    });

    it.each([
      [404, "a missing pod", undefined],
      [404, "a failed pod", { status: { phase: "Failed" } }],
      [404, "a succeeded pod", { status: { phase: "Succeeded" } }],
      [404, "a deleting pod", { ...readyPod, metadata: { deletionTimestamp: new Date() } }],
      [404, "a pod whose computer container exited", exitedContainer],
      [500, "a missing pod", undefined],
      [500, "a failed pod", { status: { phase: "Failed" } }],
      [500, "a pod whose computer container exited", exitedContainer],
    ])("after a %i reports %s as a computer that is gone", async (code, _state, pod) => {
      const reason = new Error(`Unexpected server response: ${code}`);
      const readNamespacedPod = pod
        ? vi.fn().mockResolvedValue(pod)
        : vi.fn().mockRejectedValue(Object.assign(new Error("missing"), { code: 404 }));
      const failure = await providerFor(
        { readNamespacedPod },
        vi.fn().mockRejectedValue({ error: reason }),
      )
        .prepare(computer, context)
        .catch((error: unknown) => error);

      expect(isSandboxGoneError(failure)).toBe(true);
      expect(failure).toMatchObject({ message: "Kubernetes computer pod no longer exists" });
      expect((failure as Error).cause).toBe(reason);
      expect(readNamespacedPod).toHaveBeenCalledWith(
        { name: "pod", namespace: "rakazo-sandboxes" },
        expect.anything(),
      );
    });

    it.each(["running", "read fails"])(
      "keeps the original 404 when the pod is %s",
      async (state) => {
        const reason = new Error("Unexpected server response: 404");
        const readNamespacedPod =
          state === "running"
            ? vi.fn().mockResolvedValue(readyPod)
            : vi.fn().mockRejectedValue(new Error("API unavailable"));
        const failure = await providerFor(
          { readNamespacedPod },
          vi.fn().mockRejectedValue({ error: reason }),
        )
          .prepare(computer, context)
          .catch((error: unknown) => error);

        expect(failure).toBe(reason);
        expect(isSandboxGoneError(failure)).toBe(false);
      },
    );

    it.each(["running", "unreadable"])(
      "reports a server error as an outage when the pod is %s",
      async (state) => {
        const reason = new Error("Unexpected server response: 500");
        const readNamespacedPod =
          state === "running"
            ? vi.fn().mockResolvedValue(readyPod)
            : vi.fn().mockRejectedValue(new Error("API unavailable"));
        const failure = await providerFor(
          { readNamespacedPod },
          vi.fn().mockRejectedValue({ error: reason }),
        )
          .prepare(computer, context)
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(SandboxUnresponsiveError);
        expect(failure).toMatchObject({ message: "Unexpected server response: 500" });
        expect((failure as Error).cause).toBe(reason);
        expect(isSandboxGoneError(failure)).toBe(false);
      },
    );

    it("keeps the reference when a sidecar pod cannot be deleted", async () => {
      const exec = vi.fn().mockRejectedValue(new Error("Unexpected server response: 500"));
      const del = vi.fn().mockRejectedValue(new Error("conflict"));
      const provider = providerFor(
        {
          readNamespacedPod: vi.fn().mockResolvedValue(exitedContainer),
          deleteNamespacedPod: del,
        },
        exec,
      );
      await expect(provider.prepare(computer, context)).rejects.toBeInstanceOf(
        SandboxUnresponsiveError,
      );
      expect(del).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { gracePeriodSeconds: 10, preconditions: { uid: "old-pod" } },
        }),
        expect.anything(),
      );
      expect(exec).toHaveBeenCalledOnce();
    });

    it("leaves other refusals unchanged", async () => {
      const reason = new Error("Unexpected server response: 403");
      const failure = await providerFor({}, vi.fn().mockRejectedValue({ error: reason }))
        .prepare(computer, context)
        .catch((error: unknown) => error);

      expect(failure).toBe(reason);
    });
  });

  it("validates the immutable computer image without package installation", async () => {
    const exec = successfulExec();
    const provider = providerFor({}, exec);

    await provider.prepare(computer, context);

    const command = exec.mock.calls[0]?.[3];
    expect(command).toEqual([
      "timeout",
      "--signal=TERM",
      "--kill-after=5s",
      "300s",
      "bash",
      "-c",
      expect.any(String),
    ]);
    const script = command?.[6] ?? "";
    expect(script).not.toContain("sudo");
    expect(script).not.toContain("apt-get");
    expect(script).toContain("command -v scrot");
    expect(script).toContain("command -v import");
    expect(script).toContain("computer image is missing required desktop tools");
  });

  it("creates a ready pod with required isolation metadata", async () => {
    const readNamespacedPod = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
      .mockResolvedValue(readyPod);
    const createNamespacedPod = vi.fn().mockResolvedValue(readyPod);
    const deleteNamespacedPod = vi.fn().mockResolvedValue({ status: "Success" });
    const provider = new KubernetesSandboxProvider(
      {
        namespace: "sandboxes",
        runtimeClassName: "gvisor",
        computerImage: "registry.example.test/computer:v1",
        cpuLimit: "2",
        memoryLimit: "4Gi",
        ephemeralStorageLimit: "8Gi",
        podAnnotations: { "example.test/policy": "sandbox" },
        podLabels: { "example.test/tier": "computer" },
        networkCheck: "dns.example.test:53:9153",
      },
      {
        core: { readNamespacedPod, createNamespacedPod, deleteNamespacedPod },
        exec: { exec: vi.fn() },
      } as unknown as KubernetesSandboxSdk,
    );

    const computer = await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);

    expect(computer).toMatchObject({ kind: "kubernetes", botId: "bot-a", fresh: true });
    expect(createNamespacedPod).toHaveBeenCalledOnce();
    const request = createNamespacedPod.mock.calls[0]?.[0];
    expect(request?.namespace).toBe("sandboxes");
    expect(request?.body).toMatchObject({
      metadata: {
        annotations: { "example.test/policy": "sandbox" },
        labels: {
          "app.kubernetes.io/name": "rakazo-computer",
          "example.test/tier": "computer",
          "rakazo-bot-id": "bot-a",
        },
      },
      spec: {
        automountServiceAccountToken: false,
        runtimeClassName: "gvisor",
        containers: [
          {
            image: "registry.example.test/computer:v1",
            env: expect.arrayContaining([
              { name: "RAKAZO_NETWORK_CHECK", value: "dns.example.test:53:9153" },
            ]),
            resources: { limits: { cpu: "2", memory: "4Gi", "ephemeral-storage": "8Gi" } },
          },
        ],
      },
    });
    await expect(provider.isRunning(computer, context)).resolves.toBe(true);
    await provider.destroy(computer, context);
    expect(deleteNamespacedPod).toHaveBeenCalledWith(
      expect.objectContaining({ name: computer.providerRef, namespace: "sandboxes" }),
      expect.anything(),
    );
  });

  it("streams stdout and stderr and preserves the remote exit code", async () => {
    const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      const stdout = args[4];
      const stderr = args[5];
      const status = args[8];
      queueMicrotask(() => {
        stdout?.write(Buffer.from("out"));
        stderr?.write(Buffer.from("err"));
        status?.({
          status: "Failure",
          details: { causes: [{ reason: "ExitCode", message: "7" }] },
        });
      });
      return {
        close: vi.fn(),
        onclose: null,
        onerror: null,
      } as unknown as Awaited<ReturnType<Exec["exec"]>>;
    });
    const provider = new KubernetesSandboxProvider(
      {},
      {
        core: {} as KubernetesSandboxSdk["core"],
        exec: { exec },
      },
    );
    const computer: ComputerRef = {
      id: "pod",
      botId: "bot-a",
      kind: "kubernetes",
      providerRef: "pod",
    };
    const events: ProcessEvent[] = [];

    for await (const event of provider.execute(
      computer,
      { argv: ["printf", "done"], env: { TEST_VALUE: "value" }, unsetEnv: ["OLD_VALUE"] },
      context,
    )) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: "stdout", data: "out" },
      { type: "stderr", data: "err" },
      { type: "exit", code: 7 },
    ]);
    expect(exec).toHaveBeenCalledWith(
      "rakazo-sandboxes",
      "pod",
      "computer",
      expect.arrayContaining(["TEST_VALUE=value", "OLD_VALUE", "printf", "done"]),
      expect.anything(),
      expect.anything(),
      null,
      false,
      expect.any(Function),
    );
  });

  it("attaches the controlled terminal without replacing the bot run screen fence", async () => {
    const exec = successfulExec("RAKAZO_DESKTOP=0:view-token\n");
    const provider = providerFor({}, exec);

    await provider.connectTerminal(
      computer,
      { controlToken: "control-token", cwd: "" },
      { ...context, botId: "bot-a", screenLeaseId: "run-id:7" },
    );

    const commands = exec.mock.calls
      .map((call) => (Array.isArray(call[3]) ? call[3].join(" ") : call[3]))
      .join("\n");
    expect(commands).toContain("control-token");
    expect(commands).not.toContain("run-id:7");
  });

  it("checks the provisioned pod name after reconciliation clears the reference", async () => {
    const read = vi.fn().mockResolvedValue(readyPod);
    const provider = providerFor({ readNamespacedPod: read });
    const pod = await provider.provision({ botId: computer.botId, homePath: "/unused" }, context);
    read.mockClear();
    await provider.hasMountedHome({ ...computer, providerRef: "" }, context);
    expect(read.mock.calls[0]?.[0].name).toBe(pod.providerRef);
  });

  it("reconnects to an existing ready pod without creating it", async () => {
    const create = vi.fn();
    const provider = providerFor({
      readNamespacedPod: vi.fn().mockResolvedValue(readyPod),
      createNamespacedPod: create,
    });
    const result = await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
    expect(result.fresh).toBe(false);
    expect(result.providerRef).toMatch(/^rakazo-bot-a-/);
    expect(create).not.toHaveBeenCalled();
  });

  it("does not recreate a missing unmounted pod before the first save", async () => {
    const create = vi.fn().mockResolvedValue(readyPod);
    const provider = providerFor({
      readNamespacedPod: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
        .mockResolvedValue(readyPod),
      createNamespacedPod: create,
    });
    await expect(
      provider.provision(
        {
          botId: computer.botId,
          homePath: "/unused",
          providerKind: "kubernetes",
          providerRef: computer.providerRef,
          resumeOnly: true,
        },
        context,
      ),
    ).rejects.toMatchObject({ name: "SandboxNotFoundError" });
    expect(create).not.toHaveBeenCalled();
  });

  it("handles a create conflict by reconnecting to the matching pod", async () => {
    const read = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
      .mockResolvedValue(readyPod);
    const create = vi.fn().mockRejectedValue(Object.assign(new Error("conflict"), { code: 409 }));
    const provider = providerFor({ readNamespacedPod: read, createNamespacedPod: create });
    await expect(
      provider.provision({ botId: "bot-a", homePath: "/unused" }, context),
    ).resolves.toMatchObject({ fresh: false });
  });

  it("rejects a create conflict when the winner belongs to another bot", async () => {
    const read = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
      .mockResolvedValue({ ...readyPod, metadata: { labels: { "rakazo-bot-id": "bot-b" } } });
    const create = vi.fn().mockRejectedValue(Object.assign(new Error("conflict"), { code: 409 }));
    const provider = providerFor({ readNamespacedPod: read, createNamespacedPod: create });
    await expect(
      provider.provision({ botId: "bot-a", homePath: "/unused" }, context),
    ).rejects.toThrow("belongs to another bot");
  });

  describe("mounted home", () => {
    const home = {
      homeClaim: "data-claim",
      homeColocateNamespace: "rakazo",
      homeColocateLabels: { app: "rakazo-api" },
    };

    it("mounts only the bot's home directory and pins the pod beside the volume", async () => {
      const create = vi.fn().mockResolvedValue(readyPod);
      const provider = providerFor(
        {
          readNamespacedPod: vi
            .fn()
            .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
            .mockResolvedValue(readyPod),
          createNamespacedPod: create,
        },
        vi.fn(),
        home,
      );
      await provider.provision({ botId: "team-ab12", homePath: "/data/homes/team-ab12" }, context);
      expect(create.mock.calls[0]?.[0]?.body.spec).toMatchObject({
        volumes: [{ name: "home", persistentVolumeClaim: { claimName: "data-claim" } }],
        securityContext: { fsGroup: 1000 },
        affinity: {
          podAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: [
              {
                namespaces: ["rakazo"],
                labelSelector: { matchLabels: { app: "rakazo-api" } },
                topologyKey: "kubernetes.io/hostname",
              },
            ],
          },
        },
        containers: [
          {
            volumeMounts: [{ name: "home", mountPath: "/home/rakazo", subPath: "homes/team-ab12" }],
          },
        ],
      });
      expect(create.mock.calls[0]?.[0]?.body.spec).not.toHaveProperty("tolerations");
      expect(provider.describe().capabilities.persistentHome).toBe(true);
    });

    it("refuses a bot id that is not a single folder name", async () => {
      const provider = providerFor(
        {
          readNamespacedPod: vi
            .fn()
            .mockRejectedValue(Object.assign(new Error("x"), { code: 404 })),
        },
        vi.fn(),
        home,
      );
      await expect(
        provider.provision({ botId: "../other", homePath: "/unused" }, context),
      ).rejects.toThrow("invalid bot id");
    });

    it("keeps an unmounted live pod saving until its normal stop", async () => {
      const legacy = { ...readyPod, spec: { volumes: [] } } as unknown as V1Pod;
      const del = vi.fn();
      const create = vi.fn();
      const provider = providerFor(
        {
          readNamespacedPod: vi.fn().mockResolvedValue(legacy),
          deleteNamespacedPod: del,
          createNamespacedPod: create,
        },
        vi.fn(),
        home,
      );
      await expect(provider.isRunning(computer, context)).resolves.toBe(true);
      await expect(provider.hasMountedHome(computer, context)).resolves.toBe(false);
      await expect(
        provider.provision(
          { botId: "bot-a", homePath: "/unused", providerKind: "kubernetes", providerRef: "pod" },
          context,
        ),
      ).resolves.toMatchObject({ fresh: false });
      expect(del).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    it.each(["correct", "missing-mount", "wrong-path", "wrong-home"])(
      "checks the actual home mount (%s)",
      async (kind) => {
        const pod = {
          ...readyPod,
          spec: {
            volumes: [{ name: "home", persistentVolumeClaim: { claimName: "data-claim" } }],
            containers: [
              {
                name: "computer",
                volumeMounts:
                  kind === "missing-mount"
                    ? []
                    : [
                        {
                          name: "home",
                          mountPath: kind === "wrong-path" ? "/other" : "/home/rakazo",
                          subPath: kind === "wrong-home" ? "homes/other" : "homes/bot-a",
                        },
                      ],
              },
            ],
          },
        } as V1Pod;
        await expect(
          providerFor(
            { readNamespacedPod: vi.fn().mockResolvedValue(pod) },
            vi.fn(),
            home,
          ).hasMountedHome(computer, context),
        ).resolves.toBe(kind === "correct");
      },
    );

    it("does not treat another claim as the configured home", async () => {
      const pod = {
        ...readyPod,
        spec: {
          volumes: [{ name: "home", persistentVolumeClaim: { claimName: "old-claim" } }],
          containers: [
            {
              name: "computer",
              volumeMounts: [{ name: "home", mountPath: "/home/rakazo", subPath: "homes/bot-a" }],
            },
          ],
        },
      } as V1Pod;
      await expect(
        providerFor(
          { readNamespacedPod: vi.fn().mockResolvedValue(pod) },
          vi.fn(),
          home,
        ).hasMountedHome(computer, context),
      ).resolves.toBe(false);
    });

    it("still sees a mounted home after the claim is removed from the configuration", async () => {
      const pod = {
        ...readyPod,
        spec: {
          volumes: [{ name: "home", persistentVolumeClaim: { claimName: "data-claim" } }],
          containers: [
            {
              name: "computer",
              volumeMounts: [{ name: "home", mountPath: "/home/rakazo", subPath: "homes/bot-a" }],
            },
          ],
        },
      } as V1Pod;
      await expect(
        providerFor({ readNamespacedPod: vi.fn().mockResolvedValue(pod) }).hasMountedHome(
          computer,
          context,
        ),
      ).resolves.toBe(true);
    });

    it("keeps a running pod that already mounts the home", async () => {
      const mounted = {
        ...readyPod,
        spec: { volumes: [{ name: "home", persistentVolumeClaim: { claimName: "data-claim" } }] },
      } as unknown as V1Pod;
      const del = vi.fn();
      const create = vi.fn();
      const result = await providerFor(
        {
          readNamespacedPod: vi.fn().mockResolvedValue(mounted),
          deleteNamespacedPod: del,
          createNamespacedPod: create,
        },
        vi.fn(),
        home,
      ).provision(
        { botId: "bot-a", homePath: "/unused", providerKind: "kubernetes", providerRef: "pod" },
        context,
      );
      expect(del).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(result.fresh).toBe(false);
    });

    describe("when a computer stops", () => {
      const mounted = {
        ...readyPod,
        spec: {
          volumes: [{ name: "home", persistentVolumeClaim: { claimName: "data-claim" } }],
          containers: [
            {
              name: "computer",
              volumeMounts: [{ name: "home", mountPath: "/home/rakazo", subPath: "homes/bot-a" }],
            },
          ],
        },
      } as V1Pod;
      const missing = Object.assign(new Error("missing"), { code: 404 });
      const cancelled = { ...context, signal: AbortSignal.abort(new Error("run cancelled")) };

      it.each(["stop", "destroy"] as const)(
        "closes browsers, then waits for the pod to leave (%s)",
        async (operation) => {
          const steps: string[] = [];
          let deleting = false;
          let readsLeft = 2;
          const read = vi.fn(async () => {
            if (!deleting) return mounted;
            if (readsLeft-- === 0) {
              steps.push("gone");
              throw missing;
            }
            return { ...mounted, metadata: { ...mounted.metadata, deletionTimestamp: new Date() } };
          });
          const del = vi.fn(async (_request: { gracePeriodSeconds?: number }) => {
            steps.push("delete");
            deleting = true;
            return mounted;
          });
          const exec = successfulExec();
          const provider = providerFor(
            { readNamespacedPod: read, deleteNamespacedPod: del as never },
            vi.fn((...args: Parameters<Exec["exec"]>) => {
              steps.push("close browsers");
              return exec(...args);
            }),
            home,
          );
          await provider[operation](computer, cancelled);
          expect(steps).toEqual(["close browsers", "delete", "gone"]);
          expect(del.mock.calls[0]?.[0]).toMatchObject({ gracePeriodSeconds: 10 });
        },
      );

      it("still stops a pod whose browsers cannot be closed", async () => {
        const del = vi.fn().mockResolvedValue(mounted);
        const read = vi.fn().mockResolvedValueOnce(mounted).mockRejectedValue(missing);
        const provider = providerFor(
          { readNamespacedPod: read, deleteNamespacedPod: del },
          vi.fn().mockRejectedValue(new Error("connection refused")),
          home,
        );
        await provider.stop(computer, context);
        expect(del).toHaveBeenCalledOnce();
      });

      it("removes a pod without a mounted home at once", async () => {
        const del = vi.fn().mockResolvedValue(readyPod);
        const exec = vi.fn();
        await providerFor({ deleteNamespacedPod: del }, exec, home).stop(computer, context);
        expect(exec).not.toHaveBeenCalled();
        expect(del.mock.calls[0]?.[0]).toMatchObject({ gracePeriodSeconds: 0 });
      });
    });

    it("never forces out a terminating pod that may still be writing the home", async () => {
      const lost = {
        ...readyPod,
        metadata: { ...readyPod.metadata, deletionTimestamp: new Date() },
        spec: {
          volumes: [{ name: "home", persistentVolumeClaim: { claimName: "data-claim" } }],
          containers: [
            {
              name: "computer",
              volumeMounts: [{ name: "home", mountPath: "/home/rakazo", subPath: "homes/bot-a" }],
            },
          ],
        },
      } as V1Pod;
      const del = vi.fn();
      const create = vi.fn();
      // The claim is no longer configured, but the old pod still mounts it.
      await expect(
        providerFor(
          {
            readNamespacedPod: vi.fn().mockResolvedValue(lost),
            deleteNamespacedPod: del,
            createNamespacedPod: create,
          },
          vi.fn(),
          { readyTimeoutMs: 1 },
        ).provision(
          { botId: "bot-a", homePath: "/unused", providerKind: "kubernetes", providerRef: "pod" },
          context,
        ),
      ).rejects.toThrow("was not deleted");
      expect(del).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    it("requires the pod-affinity target", () => {
      expect(() => new KubernetesSandboxProvider({ homeClaim: "data-claim" })).toThrow(
        "pod-affinity",
      );
    });
  });

  it("rejects a pod carrying another bot's label", async () => {
    const provider = providerFor({
      readNamespacedPod: vi
        .fn()
        .mockResolvedValue({ ...readyPod, metadata: { labels: { "rakazo-bot-id": "bot-b" } } }),
    });
    await expect(
      provider.provision(
        { botId: "bot-a", homePath: "/unused", providerKind: "kubernetes", providerRef: "pod" },
        context,
      ),
    ).rejects.toThrow("belongs to another bot");
  });

  it.each([
    ["Failed", { ...readyPod, status: { phase: "Failed" } }],
    ["Succeeded", { ...readyPod, status: { phase: "Succeeded" } }],
    ["Running with an exited computer container", exitedContainer],
  ] as const)("replaces a pod that is %s", async (_state, terminal) => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(terminal)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(readyPod);
    const del = vi.fn().mockResolvedValue({ status: "Success" });
    const create = vi.fn().mockResolvedValue(readyPod);
    const provider = providerFor({
      readNamespacedPod: read,
      deleteNamespacedPod: del,
      createNamespacedPod: create,
    });
    await expect(
      providerFor({ readNamespacedPod: vi.fn().mockResolvedValue(terminal) }).isRunning(
        computer,
        context,
      ),
    ).resolves.toBe(false);
    await provider.provision(
      { botId: "bot-a", homePath: "/unused", providerKind: "kubernetes", providerRef: "pod" },
      context,
    );
    expect(del).toHaveBeenCalledWith(
      expect.objectContaining(
        terminal === exitedContainer
          ? { body: { gracePeriodSeconds: 10, preconditions: { uid: "old-pod" } } }
          : { gracePeriodSeconds: 0 },
      ),
      expect.anything(),
    );
    expect(create).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: "an image that cannot be pulled",
      status: {
        containerStatuses: [
          {
            name: "computer",
            state: { waiting: { reason: "ImagePullBackOff", message: "Back-off pulling image" } },
          },
        ],
      },
      reason: "ImagePullBackOff: Back-off pulling image",
    },
    {
      name: "no node with room",
      status: {
        conditions: [
          {
            type: "PodScheduled",
            status: "False",
            reason: "Unschedulable",
            message: "0/1 nodes are available: 1 Insufficient memory.",
          },
        ],
      },
      reason: "Unschedulable: 0/1 nodes are available: 1 Insufficient memory.",
    },
  ])("times out on $name, says why and deletes the new pod", async ({ status, reason }) => {
    const read = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
      .mockResolvedValue({ ...readyPod, status: { phase: "Pending", ...status } });
    const del = vi.fn().mockResolvedValue({ status: "Success" });
    const provider = providerFor({ readNamespacedPod: read, deleteNamespacedPod: del }, vi.fn(), {
      readyTimeoutMs: 1,
    });
    const failure = await provider
      .provision({ botId: "bot-a", homePath: "/unused" }, context)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxUnavailableError);
    expect(((failure as Error).cause as Error).message).toMatch(
      new RegExp(`did not become ready within 1 ms: ${reason}$`),
    );
    expect(del).toHaveBeenCalledOnce();
  });

  it("keeps waiting for a pod through a brief API outage", async () => {
    const read = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
      .mockRejectedValueOnce(Object.assign(new Error("etcd leader changed"), { code: 500 }))
      .mockResolvedValue(readyPod);
    const del = vi.fn();
    const provider = providerFor({ readNamespacedPod: read, deleteNamespacedPod: del });
    await expect(
      provider.provision({ botId: "bot-a", homePath: "/unused" }, context),
    ).resolves.toMatchObject({ fresh: true });
    expect(del).not.toHaveBeenCalled();
  });

  it("stops waiting at once when the API refuses the read", async () => {
    const refusal = Object.assign(new Error("forbidden"), { code: 403 });
    const read = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
      .mockRejectedValue(refusal);
    const provider = providerFor({ readNamespacedPod: read });
    await expect(provider.provision({ botId: "bot-a", homePath: "/unused" }, context)).rejects.toBe(
      refusal,
    );
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("rejects when a pod disappears while waiting for readiness", async () => {
    const read = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
      .mockRejectedValue(Object.assign(new Error("gone"), { code: 404 }));
    const del = vi.fn();
    const provider = providerFor({ readNamespacedPod: read, deleteNamespacedPod: del });
    await expect(
      provider.provision({ botId: "bot-a", homePath: "/unused" }, context),
    ).rejects.toThrow("disappeared while starting");
    expect(del).toHaveBeenCalledOnce();
  });

  it("uses the requested pod security and lifecycle fields", async () => {
    const create = vi.fn().mockResolvedValue(readyPod);
    const read = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
      .mockResolvedValue(readyPod);
    const provider = providerFor({ createNamespacedPod: create, readNamespacedPod: read });
    await provider.provision({ botId: "bot-a", homePath: "/unused" }, context);
    const spec = create.mock.calls[0]?.[0].body?.spec;
    expect(spec).toMatchObject({
      automountServiceAccountToken: false,
      restartPolicy: "Never",
    });
    expect(spec?.containers[0]?.securityContext).toEqual({
      runAsNonRoot: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    });
  });

  describe("storage counted against the pod's limit", () => {
    const limited = (limit: string | undefined, mountsHome = false) =>
      ({
        ...readyPod,
        spec: {
          volumes: [{ name: "home", persistentVolumeClaim: { claimName: "data" } }],
          containers: [
            {
              name: "computer",
              resources: { limits: limit ? { "ephemeral-storage": limit } : {} },
              volumeMounts: mountsHome
                ? [{ name: "home", mountPath: "/home/rakazo", subPath: "homes/bot-a" }]
                : [],
            },
          ],
        },
      }) as unknown as V1Pod;
    const du = "2048\t/tmp\n4\t/var/tmp\n2052\ttotal\n";
    const measure = async (pod: V1Pod) => {
      const exec = successfulExec(du, "du: cannot read directory\n", 1);
      const provider = providerFor({ readNamespacedPod: vi.fn().mockResolvedValue(pod) }, exec);
      const storage = await provider.storageCap(computer, context);
      return { storage, command: exec.mock.calls[0]?.[3] };
    };

    it.each([
      ["8Gi", 8n * 1024n ** 3n],
      ["1.5Gi", 1536n * 1024n ** 2n],
      ["500M", 500_000_000n],
      ["1000000", 1_000_000n],
      ["1e9", 1_000_000_000n],
      ["2E", 2n * 10n ** 18n],
    ])("reads a limit of %s from the running pod", async (limit, limitBytes) => {
      const { storage, command } = await measure(limited(limit));
      expect(storage).toEqual({ usedBytes: 2052n * 1024n, limitBytes });
      expect(command).toContain("/home/rakazo");
      // The scan ends in the pod itself, not only for the caller.
      expect(command).toEqual(expect.arrayContaining(["timeout", "5s", "du"]));
    });

    it("leaves out a mounted home, which is on its own volume", async () => {
      const { storage, command } = await measure(limited("8Gi", true));
      expect(storage?.usedBytes).toBe(2052n * 1024n);
      expect(command).not.toContain("/home/rakazo");
    });

    it("measures nothing for a pod without a limit", async () => {
      expect(await measure(limited(undefined))).toEqual({
        storage: undefined,
        command: undefined,
      });
    });
  });

  it("parses split UTF-8 output and preserves separate streams", async () => {
    const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      const out = args[4];
      const err = args[5];
      const status = args[8];
      queueMicrotask(() => {
        out?.write(Buffer.from([0xe2]));
        err?.write(Buffer.from("err-"));
        out?.write(Buffer.from([0x82, 0xac]));
        err?.write(Buffer.from("tail"));
        status?.({ status: "Success" });
      });
      return { close: vi.fn(), onclose: null, onerror: null } as unknown as Awaited<
        ReturnType<Exec["exec"]>
      >;
    });
    const events = [];
    for await (const event of providerFor({}, exec).execute(computer, { argv: ["true"] }, context))
      events.push(event);
    expect(
      events
        .filter((event) => event.type === "stdout")
        .map((event) => event.data)
        .join(""),
    ).toBe("€");
    expect(
      events
        .filter((event) => event.type === "stderr")
        .map((event) => event.data)
        .join(""),
    ).toBe("err-tail");
    expect(events.at(-1)).toEqual({ type: "exit", code: 0 });
  });

  it("falls back to exit code 1 when Kubernetes omits an exit code", async () => {
    const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      queueMicrotask(() => args[8]?.({ status: "Failure" }));
      return { close: vi.fn(), onclose: null, onerror: null } as unknown as Awaited<
        ReturnType<Exec["exec"]>
      >;
    });
    const events = [];
    for await (const event of providerFor({}, exec).execute(computer, { argv: ["false"] }, context))
      events.push(event);
    expect(events.at(-1)).toEqual({ type: "exit", code: 1 });
  });

  it("preserves the timeout command's 124 exit fallback", async () => {
    const events = [];
    for await (const event of providerFor({}, successfulExec("", "timed out", 124)).execute(
      computer,
      { argv: ["sleep", "10"], timeoutMs: 1_000 },
      context,
    ))
      events.push(event);
    expect(events.at(-1)).toEqual({ type: "exit", code: 124 });
  });

  it("rejects Kubernetes exec socket errors", async () => {
    const exec = vi.fn(async () => {
      const socket = {
        close: vi.fn(),
        onclose: null as (() => void) | null,
        onerror: null as ((event: { error: Error }) => void) | null,
      };
      setTimeout(() => socket.onerror?.({ error: new Error("socket broke") }), 0);
      return socket as unknown as Awaited<ReturnType<Exec["exec"]>>;
    });
    const iterator = providerFor({}, exec)
      .execute(computer, { argv: ["true"] }, context)
      [Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toThrow("socket broke");
  });

  it("cancels immediately with stderr and exit code 130", async () => {
    const controller = new AbortController();
    controller.abort();
    const events = [];
    for await (const event of providerFor().execute(
      computer,
      { argv: ["sleep", "10"] },
      { ...context, signal: controller.signal },
    ))
      events.push(event);
    expect(events).toEqual([
      { type: "stderr", data: "command aborted\n" },
      { type: "exit", code: 130 },
    ]);
  });

  it("normalizes working directories, validates env names, and wraps timeouts", async () => {
    const exec = successfulExec();
    const provider = providerFor({}, exec);
    for await (const _event of provider.execute(
      computer,
      { argv: ["printf", "x"], cwd: "nested/dir", env: { OK_1: "yes" }, timeoutMs: 2_000 },
      context,
    )) {
      /* consume */
    }
    const command = exec.mock.calls[0]?.[3];
    expect(command).toContain("/home/rakazo/nested/dir");
    expect(command).toContain("OK_1=yes");
    expect(command).toContain("2s");
    const invalid = provider
      .execute(computer, { argv: ["true"], env: { "BAD-NAME": "no" } }, context)
      [Symbol.asyncIterator]();
    await expect(invalid.next()).rejects.toThrow("invalid environment name");
  });

  it("passes TTY mode and leaves stderr detached", async () => {
    const exec = successfulExec("terminal");
    const events = [];
    for await (const event of providerFor({}, exec).execute(
      computer,
      { argv: ["tty"], pty: true },
      context,
    ))
      events.push(event);
    expect(exec.mock.calls[0]?.[5]).toBeNull();
    expect(exec.mock.calls[0]?.[7]).toBe(true);
    expect(events).toContainEqual({ type: "stdout", data: "terminal" });
    expect(events.some((event) => event.type === "stderr")).toBe(false);
  });

  it("lists files with kinds, executable flags, and sorting", async () => {
    const exec = successfulExec(
      ["z", "f", "2", "644", "folder", "d", "0", "755", "a", "f", "1", "755", ""].join("\0"),
    );
    const result = await providerFor({}, exec).listFiles(computer, "", context);
    expect(result.map(({ path, kind, executable }) => ({ path, kind, executable }))).toEqual([
      { path: "a", kind: "file", executable: true },
      { path: "folder", kind: "dir", executable: undefined },
      { path: "z", kind: "file", executable: undefined },
    ]);
  });

  it("rejects list errors", async () => {
    await expect(
      providerFor({}, successfulExec("", "find failed", 2)).listFiles(computer, "", context),
    ).rejects.toThrow("find failed");
  });

  it("checks file size before cat and streams file contents", async () => {
    const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      const command = args[3];
      const out = args[4];
      const status = args[8];
      queueMicrotask(() => {
        out?.write(command.includes("stat") ? "3" : "abc");
        status?.({ status: "Success" });
      });
      return { close: vi.fn(), onclose: null, onerror: null } as unknown as Awaited<
        ReturnType<Exec["exec"]>
      >;
    });
    const provider = providerFor({}, exec);
    await expect(provider.readFile(computer, "f", context, { maxBytes: 2 })).rejects.toThrow(
      "exceeds 2 bytes",
    );
    expect(exec).toHaveBeenCalledOnce();
    await expect(provider.readFile(computer, "f", context)).resolves.toEqual(
      new Uint8Array(Buffer.from("abc")),
    );
  });

  it("writes files atomically with executable and regular permissions", async () => {
    const exec = successfulExec();
    const provider = providerFor({}, exec);
    await provider.writeFile(
      computer,
      { path: "bin/tool", content: Buffer.from("x"), executable: true },
      context,
    );
    expect(String(exec.mock.calls[0]?.[3])).toContain('mv -f -- "$temporary" "$target"');
    expect(String(exec.mock.calls[0]?.[3])).toContain("700");
    await provider.writeFile(computer, { path: "data", content: Buffer.from("x") }, context);
    expect(String(exec.mock.calls[1]?.[3])).toContain("600");
  });

  it("propagates write failures", async () => {
    await expect(
      providerFor({}, successfulExec("", "write denied", 1)).writeFile(
        computer,
        { path: "data", content: Buffer.from("x") },
        context,
      ),
    ).rejects.toThrow("write denied");
  });

  it("exports binary files without attaching stdin to the archive exec", async () => {
    const binary = Buffer.alloc(2 * 1024 * 1024, 0xa5);
    const staged: Buffer[] = [];
    const commands: string[][] = [];
    const archive = Buffer.concat([
      ...encodeTarEntry("a.txt", binary),
      ...encodeTarEntry("run.sh", Buffer.from("#!"), true),
      TAR_END,
    ]);
    const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      const command = args[3];
      if (!Array.isArray(command)) throw new Error("expected argv");
      commands.push(command);
      if (args[6]) {
        // The staging write is an exact-length read with held-open stdin (see RawExec):
        // this fake reports status once it has consumed the promised byte count.
        const bytes = Number(command.at(-1));
        let consumed = 0;
        args[6].on("data", (chunk: Buffer) => {
          staged.push(Buffer.from(chunk));
          consumed += chunk.length;
          if (Number.isFinite(bytes) && consumed >= bytes) args[8]?.({ status: "Success" });
        });
        args[6].on("end", () => args[8]?.({ status: "Success" }));
      } else
        queueMicrotask(() => {
          if (
            command.includes("find") ||
            command.some((arg) => arg.includes("find . -regextype"))
          ) {
            args[4]?.write(["a.txt", ".browser-profiles/Cache/blob", "run.sh", ""].join("\0"));
          } else if (command.includes("tar")) {
            expect(args[6]).toBeNull();
            args[4]?.write(archive.subarray(0, 700));
            args[4]?.write(archive.subarray(700));
          }
          args[8]?.({ status: "Success" });
        });
      return { close: vi.fn(), onclose: null, onerror: null } as unknown as Awaited<
        ReturnType<Exec["exec"]>
      >;
    });
    const files = [];
    for await (const file of providerFor({}, exec).exportWorkspace(computer, context))
      files.push(file);
    expect(commands[0]?.join(" ")).toContain("Browser.close");
    expect(commands.filter((command) => command.includes("tar"))).toHaveLength(1);
    expect(Buffer.concat(staged).toString()).toBe("a.txt\0run.sh\0");
    expect(commands.at(-1)?.slice(0, 4)).toEqual([
      "timeout",
      "--signal=TERM",
      "--kill-after=5s",
      "10s",
    ]);
    expect(commands.at(-1)).toContain("rm");
    // Element-wise toEqual on a 2 MiB array takes minutes; compare bytes directly.
    expect(Buffer.from(files[0]!.content).equals(binary)).toBe(true);
    expect(files).toEqual([
      { path: "a.txt", content: expect.any(Uint8Array) },
      { path: "run.sh", content: new Uint8Array(Buffer.from("#!")), executable: true },
    ]);
  });

  it("imports large files through bounded chunks in one tar exec", async () => {
    const stdinChunks: Buffer[] = [];
    const large = Buffer.alloc(64 * 1024 * 1024, 0xa5);
    let largestChunk = 0;
    // Held-open stdin never signals end-of-stream; like the real `tar -x`, this fake reports
    // status once it has consumed the archive through its end-of-archive marker.
    const archiveBytes = 512 + 64 * 1024 * 1024 + 1024;
    let consumed = 0;
    const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      const stdin = args[6];
      if (stdin) {
        stdin.on("data", (data: Buffer) => {
          largestChunk = Math.max(largestChunk, data.length);
          stdinChunks.push(data);
          consumed += data.length;
          if (consumed >= archiveBytes) args[8]?.({ status: "Success" });
        });
        stdin.on("end", () => args[8]?.({ status: "Success" }));
      } else {
        queueMicrotask(() => args[8]?.({ status: "Success" }));
      }
      return { close: vi.fn(), onclose: null, onerror: null } as unknown as Awaited<
        ReturnType<Exec["exec"]>
      >;
    });
    async function* files() {
      yield { path: "one", content: Buffer.from("1") };
      yield { path: `${"d/".repeat(60)}two`, content: Buffer.from("2"), executable: true };
      yield { path: "large.bin", content: large };
    }
    await providerFor({}, exec).importWorkspace(computer, files(), context);
    const tarCalls = exec.mock.calls.filter((call) => (call[3] as string[]).includes("tar"));
    expect(tarCalls).toHaveLength(1);
    expect(largestChunk).toBeLessThanOrEqual(1024 * 1024);
    const reader = new TarReader(large.length);
    const read = reader.push(Buffer.concat(stdinChunks));
    expect(Buffer.from(read[2]!.content).equals(large)).toBe(true);
    expect(read.map((file) => [file.path, file.executable])).toEqual([
      ["one", undefined],
      [`${"d/".repeat(60)}two`, true],
      ["large.bin", undefined],
    ]);
  });

  it("reports a connection closing before status when importing a workspace", async () => {
    const socket = execSocket();
    const exec = vi.fn(async () => asExecSocket(socket));
    async function* files() {
      yield { path: "one", content: Buffer.from("1") };
    }
    const importing = providerFor({}, exec).importWorkspace(computer, files(), context);
    const rejection = expect(importing).rejects.toThrow(
      "Kubernetes exec connection closed before the command reported a status (close code 1000)",
    );
    await vi.waitFor(() => expect(socket.onclose).toBeTypeOf("function"));
    socket.onclose?.({ code: 1000 });
    await rejection;
  });

  it("stops importing on cancellation", async () => {
    const controller = new AbortController();
    async function* files() {
      yield { path: "one", content: Buffer.from("1") };
      controller.abort();
      yield { path: "two", content: Buffer.from("2") };
    }
    const consuming = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      const stdin = args[6];
      if (stdin) stdin.on("data", () => undefined);
      else queueMicrotask(() => args[8]?.({ status: "Success" }));
      return { close: vi.fn(), onclose: null, onerror: null } as unknown as Awaited<
        ReturnType<Exec["exec"]>
      >;
    });
    await expect(
      providerFor({}, consuming).importWorkspace(computer, files(), {
        ...context,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });

  it("formats screen URLs for IPv4 and IPv6 and rejects missing IP", async () => {
    const screenPod = (podIP?: string) => ({ ...readyPod, status: { ...readyPod.status, podIP } });
    for (const [ip, host] of [
      ["10.0.0.8", "10.0.0.8"],
      ["2001:db8::1", "[2001:db8::1]"],
    ] as const) {
      const exec = successfulExec("RAKAZO_DESKTOP=0:token");
      const provider = providerFor(
        { readNamespacedPod: vi.fn().mockResolvedValue(screenPod(ip)) },
        exec,
      );
      await expect(
        provider.connectScreen(computer, { view: "stream", interactive: false }, context),
      ).resolves.toMatchObject({
        url: expect.stringContaining(`http://${host}:`),
      });
      // vnc.html reads localStorage, which the sandboxed frame forbids.
      await expect(
        provider.connectScreen(computer, { view: "stream", interactive: false }, context),
      ).resolves.toMatchObject({ url: expect.stringContaining("/embed.html") });
      const commands = exec.mock.calls.map((call) => (call[3] as string[]).join(" ")).join("\n");
      expect(commands).toContain(`${ip.includes(":") ? "::" : "0.0.0.0"}:6100`);
    }
    await expect(
      providerFor(
        { readNamespacedPod: vi.fn().mockResolvedValue(screenPod(undefined)) },
        successfulExec("RAKAZO_DESKTOP=0:token"),
      ).connectScreen(computer, { view: "stream", interactive: false }, context),
    ).rejects.toThrow("no pod IP");
  });

  it("reports running only for Kubernetes computers in Running phase", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(readyPod)
      .mockResolvedValueOnce({ ...readyPod, status: { phase: "Pending" } });
    const provider = providerFor({ readNamespacedPod: read });
    await expect(provider.isRunning(computer, context)).resolves.toBe(true);
    await expect(provider.isRunning(computer, context)).resolves.toBe(false);
    await expect(provider.isRunning({ ...computer, kind: "docker" }, context)).resolves.toBe(false);
  });

  it.each(["stop", "destroy"] as const)(
    "%s deletes immediately and ignores 404",
    async (method) => {
      const del = vi.fn().mockRejectedValue(Object.assign(new Error("gone"), { code: 404 }));
      const provider = providerFor({ deleteNamespacedPod: del });
      await expect(provider[method](computer, context)).resolves.toBeUndefined();
      expect(del).toHaveBeenCalledWith(
        expect.objectContaining({ gracePeriodSeconds: 0, name: "pod" }),
        expect.anything(),
      );
    },
  );

  it("describes contract and capabilities", () => {
    expect(providerFor().describe()).toMatchObject({
      contractVersion: "1",
      capabilities: {
        graphical: true,
        pty: true,
        snapshots: true,
        takeover: true,
        persistentHome: false,
        multiScreen: true,
      },
    });
  });
  it("offers the page tools and runs them on the computer", async () => {
    // The run offers browser_navigate, browser_snapshot and browser_act only when the sandbox
    // provider implements pageBrowser; that is also what makes fill_secret reachable.
    const provider = providerFor();
    expect(new ComputerBrowserProvider({ sandbox: provider }).describe().capabilities.page).toBe(
      true,
    );
    const desktops = (
      provider as unknown as {
        desktops: { pageBrowser: (...args: unknown[]) => Promise<unknown> };
      }
    ).desktops;
    const run = vi.spyOn(desktops, "pageBrowser").mockResolvedValue({ ok: true });
    const request = { command: "snapshot" as const };
    await expect(provider.pageBrowser(computer, request, context)).resolves.toEqual({ ok: true });
    expect(run).toHaveBeenCalledWith(computer, request, context);
  });
  it("waits for a terminating pod before creating its replacement", async () => {
    const dying = {
      ...readyPod,
      metadata: { ...readyPod.metadata, deletionTimestamp: new Date() },
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce(dying)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(readyPod);
    const create = vi.fn().mockResolvedValue(readyPod);
    const provider = providerFor({ readNamespacedPod: read, createNamespacedPod: create });
    await expect(provider.isRunning(computer, context)).resolves.toBe(false);
    read
      .mockReset()
      .mockResolvedValueOnce(dying)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(readyPod);
    await expect(
      provider.provision(
        { botId: "bot-a", homePath: "/unused", providerKind: "kubernetes", providerRef: "pod" },
        context,
      ),
    ).resolves.toMatchObject({ fresh: true });
    expect(create).toHaveBeenCalledOnce();
  });

  it("replaces a pod stuck terminating on a lost node", async () => {
    const lost = {
      ...readyPod,
      metadata: { ...readyPod.metadata, uid: "lost-pod", deletionTimestamp: new Date() },
    };
    const missing = Object.assign(new Error("missing"), { code: 404 });
    let current: V1Pod | undefined = lost;
    const create = vi.fn(async (_request: { body: V1Pod }) => (current = readyPod));
    const provider = providerFor({
      readNamespacedPod: vi.fn(async () => {
        if (!current) throw missing;
        return current;
      }) as never,
      // Without a kubelet to confirm it, only a delete with no grace removes the pod. The API
      // server reads the grace period from the body when there is one.
      deleteNamespacedPod: vi.fn(
        async ({
          body,
        }: {
          body: { gracePeriodSeconds?: number; preconditions: { uid: string } };
        }) => {
          if (body.gracePeriodSeconds === 0 && body.preconditions.uid === "lost-pod")
            current = undefined;
          return lost;
        },
      ) as never,
      createNamespacedPod: create as never,
    });
    await expect(
      provider.provision(
        { botId: "bot-a", homePath: "/unused", providerKind: "kubernetes", providerRef: "pod" },
        context,
      ),
    ).resolves.toMatchObject({ fresh: true });
    expect(create.mock.calls[0]?.[0].body.spec?.tolerations).toEqual(
      ["not-ready", "unreachable"].map((condition) => ({
        key: `node.kubernetes.io/${condition}`,
        operator: "Exists",
        effect: "NoExecute",
        tolerationSeconds: 60,
      })),
    );
  });

  it("does not return a pod that starts terminating during readiness", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(readyPod)
      .mockResolvedValue({
        ...readyPod,
        metadata: { ...readyPod.metadata, deletionTimestamp: new Date() },
      });
    await expect(
      providerFor({ readNamespacedPod: read }).provision(
        { botId: "bot-a", homePath: "/unused", providerRef: "pod", providerKind: "kubernetes" },
        context,
      ),
    ).rejects.toMatchObject({ name: "SandboxNotFoundError" });
  });

  it.each(["abort", "timeout"])(
    "finishes %s while exec is connecting and closes a late socket",
    async (mode) => {
      vi.useFakeTimers();
      try {
        let connect!: Deferred<Awaited<ReturnType<Exec["exec"]>>>;
        const exec = vi.fn(() => {
          connect = deferred<Awaited<ReturnType<Exec["exec"]>>>();
          return connect.promise;
        });
        const controller = new AbortController();
        const consume = async () => {
          const events: ProcessEvent[] = [];
          for await (const event of providerFor({}, exec).execute(
            computer,
            { argv: ["sleep", "10"], timeoutMs: 1_000 },
            { ...context, signal: controller.signal },
          ))
            events.push(event);
          return events;
        };
        const result = consume();
        await vi.advanceTimersByTimeAsync(0);
        if (mode === "abort") controller.abort();
        else await vi.advanceTimersByTimeAsync(11_000);
        expect(await result).toContainEqual({ type: "exit", code: mode === "abort" ? 130 : 124 });
        const socket = { close: vi.fn() } as unknown as Awaited<ReturnType<Exec["exec"]>>;
        connect.resolve(socket);
        await vi.advanceTimersByTimeAsync(0);
        expect(socket.close).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([undefined, exitedContainer, { ...readyPod, status: { phase: "Failed" } }])(
    "reports confirmed pod loss during control cleanup",
    async (pod) => {
      const read = vi.fn().mockResolvedValue(pod);
      await expect(
        providerFor(
          { readNamespacedPod: read },
          successfulExec("", "desktop broke", 1),
        ).setScreenControl(computer, false, context, "control-token"),
      ).rejects.toMatchObject({ name: "SandboxNotFoundError" });
    },
  );

  it("does not classify a desktop error on a live pod as pod loss", async () => {
    await expect(
      providerFor({}, successfulExec("", "desktop broke", 1)).setScreenControl(
        computer,
        false,
        context,
        "control-token",
      ),
    ).rejects.toThrow("desktop broke");
  });

  it("does not classify an API outage as pod loss", async () => {
    const provider = providerFor({
      readNamespacedPod: vi.fn().mockRejectedValue(new Error("API offline")),
    });
    await expect(
      provider.setScreenControl(computer, false, context, "control-token"),
    ).rejects.toThrow("API offline");
  });

  it.skipIf(process.platform !== "linux")(
    "exports real GNU tar long paths and hardlinks intact",
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "rakazo-tar-"));
      try {
        const long = `nested/${"a".repeat(110)}.txt`;
        await mkdir(path.join(root, "nested"));
        await writeFile(path.join(root, long), "long file");
        await link(path.join(root, long), path.join(root, "linked.txt"));
        const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
          const argv = args[3] as string[];
          const script = argv[argv.indexOf("bash") + 2];
          queueMicrotask(() => {
            if (script?.includes(" workspace-save ")) {
              args[4]?.write(
                execFileSync("bash", [
                  "-c",
                  script.replace(`cd ${shellQuote("/home/rakazo")}`, `cd ${shellQuote(root)}`),
                ]),
              );
            } else if (args[6]) {
              args[6].resume();
            } else if (argv.includes("tar")) {
              const command = argv.slice(argv.indexOf("tar") + 1);
              command[command.indexOf("-C") + 1] = root;
              command.splice(command.indexOf("-T"), 2, long, "linked.txt");
              args[4]?.write(execFileSync("tar", command));
            }
            args[8]?.({ status: "Success" });
          });
          return { close: vi.fn() } as unknown as Awaited<ReturnType<Exec["exec"]>>;
        });
        const exported = [];
        for await (const file of providerFor({}, exec).exportWorkspace(computer, context))
          exported.push(file);
        expect(exported.map((file) => file.path)).toEqual([long, "linked.txt"]);
        expect(exported.map((file) => Buffer.from(file.content).toString())).toEqual([
          "long file",
          "long file",
        ]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it.each(["caller", "deadline"])("bounds stalled desktop environment reads (%s)", async (mode) => {
    vi.useFakeTimers();
    const timeout = fakeRequestDeadline();
    try {
      const controller = new AbortController();
      const read = vi.fn<KubernetesSandboxSdk["core"]["readNamespacedPod"]>(
        () => new Promise<V1Pod>(() => {}),
      );
      const provider = providerFor({ readNamespacedPod: read });
      const result = provider.releaseScreen(computer, { ...context, signal: controller.signal });
      const assertion = expect(result).rejects.toThrow();
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      if (mode === "caller") controller.abort(new Error("caller cancelled"));
      else await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
      const options = read.mock.calls[0]?.[1];
      const setSignal = vi.fn();
      await options?.middleware?.[0]?.pre({ setSignal } as never).toPromise();
      expect(setSignal).toHaveBeenCalledWith(expect.objectContaining({ aborted: true }));
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bounds stalled pod deletion without letting cancellation skip it", async () => {
    vi.useFakeTimers();
    const timeout = fakeRequestDeadline();
    try {
      const cancelled = AbortSignal.abort(new Error("run cancelled"));
      const terminalPod = { ...readyPod, status: { phase: "Failed" } };
      const operations = [
        (provider: KubernetesSandboxProvider) =>
          provider.stop(computer, { ...context, signal: cancelled }),
        (provider: KubernetesSandboxProvider) =>
          provider.destroy(computer, { ...context, signal: cancelled }),
        (provider: KubernetesSandboxProvider) =>
          provider.provision({ botId: "bot-a", homePath: "/unused", providerRef: "pod" }, context),
      ];
      for (const operation of operations) {
        const del = vi.fn<KubernetesSandboxSdk["core"]["deleteNamespacedPod"]>(
          () => new Promise<V1Pod>(() => {}),
        );
        const provider = providerFor({
          readNamespacedPod: vi.fn().mockResolvedValue(terminalPod),
          deleteNamespacedPod: del,
        });
        let outcome: unknown = "pending";
        operation(provider).catch((error) => {
          outcome = error;
        });
        await vi.waitFor(() => expect(del).toHaveBeenCalledOnce());
        expect(outcome).toBe("pending");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(outcome).toEqual(new Error("request deadline"));
        const setSignal = vi.fn();
        await del.mock.calls[0]?.[1]?.middleware?.[0]?.pre({ setSignal } as never).toPromise();
        expect(setSignal).toHaveBeenCalledWith(expect.objectContaining({ aborted: true }));
      }
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("returns the original start error after cleanup outlasts a cancelled caller", async () => {
    vi.useFakeTimers();
    const timeout = fakeRequestDeadline();
    try {
      const controller = new AbortController();
      const read = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
        .mockReturnValue(new Promise<V1Pod>(() => {}));
      const del = vi.fn(() => new Promise<V1Pod>(() => {}));
      const provider = providerFor({ readNamespacedPod: read, deleteNamespacedPod: del });
      let outcome: unknown = "pending";
      provider
        .provision(
          { botId: "bot-a", homePath: "/unused" },
          { ...context, signal: controller.signal },
        )
        .catch((error) => {
          outcome = error;
        });
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      controller.abort(new Error("caller cancelled"));
      await vi.waitFor(() => expect(del).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(19_000);
      expect(outcome).toBe("pending");
      await vi.advanceTimersByTimeAsync(1_000);
      // Two tries of 10 seconds each fill the cleanup's 20 seconds.
      expect(del).toHaveBeenCalledTimes(2);
      expect(outcome).toEqual(new Error("caller cancelled"));
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  describe("a pod created by a start that then fails", () => {
    const failedPod = { ...readyPod, status: { phase: "Failed" } };
    const start = async (del: KubernetesSandboxSdk["core"]["deleteNamespacedPod"]) => {
      const read = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 404 }))
        .mockResolvedValue(failedPod);
      const create = vi.fn().mockResolvedValue(readyPod);
      const provider = providerFor({
        readNamespacedPod: read,
        createNamespacedPod: create,
        deleteNamespacedPod: del,
      });
      const outcome = await settleMachineCleanup(() =>
        provider.provision({ botId: "bot-a", homePath: "/unused" }, context),
      );
      const pod: string = create.mock.calls[0]![0].body.metadata.name;
      return { ...outcome, pod };
    };

    it("is deleted, trying a failed delete again", async () => {
      const del = vi
        .fn()
        .mockRejectedValueOnce(new Error("connection reset"))
        .mockResolvedValue({ status: "Success" });

      const { error, left, pod } = await start(del);

      expect(error).toEqual(new Error(`Kubernetes pod ${pod} entered phase Failed`));
      expect(del).toHaveBeenCalledTimes(2);
      expect(left).toEqual([]);
    });

    it("is reported when it cannot be deleted, and the start's own error stands", async () => {
      const del = vi.fn().mockRejectedValue(new Error("connection reset"));

      const { error, left, pod } = await start(del);

      expect(error).toEqual(new Error(`Kubernetes pod ${pod} entered phase Failed`));
      expect(del).toHaveBeenCalledTimes(4);
      expect(left).toEqual([{ provider: "kubernetes", machineId: pod }]);
    });
  });
});

/** Queued stdout cap of one raw exec. A stalled reader must not hold more than this. */
const STDOUT_BOUND_BYTES = 8 * 1024 * 1024;
const STDOUT_CHUNK_BYTES = 1024 * 1024;

function execSocket() {
  return {
    close: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    onclose: null as ((event?: { code: number; reason?: string }) => void) | null,
    onerror: null as ((event: unknown) => void) | null,
  };
}

function asExecSocket(socket: ReturnType<typeof execSocket>): Awaited<ReturnType<Exec["exec"]>> {
  return socket as unknown as Awaited<ReturnType<Exec["exec"]>>;
}

/** Writes 1 MiB chunks until the stream asks the caller to wait, then keeps going after `drain`. */
function writeChunks(
  stdout: PassThrough,
  count: number,
  onWritten: (bytes: number) => void,
): Promise<void> {
  return (async () => {
    for (let index = 0; index < count; index += 1) {
      const chunk = Buffer.alloc(STDOUT_CHUNK_BYTES);
      chunk[0] = index;
      onWritten(chunk.byteLength);
      if (!stdout.write(chunk)) await once(stdout, "drain");
    }
  })();
}

function takeMarks(data: string, offset: number, marks: number[]): number {
  let local = 0;
  let cursor = offset;
  while (local < data.length) {
    if (cursor % STDOUT_CHUNK_BYTES === 0) marks.push(data.charCodeAt(local));
    const step = Math.min(STDOUT_CHUNK_BYTES - (cursor % STDOUT_CHUNK_BYTES), data.length - local);
    local += step;
    cursor += step;
  }
  return cursor;
}

class OpenExec extends KubernetesSandboxProvider {
  run(
    target: ComputerRef,
    command: string[],
    signal: AbortSignal,
    timeoutMs: number,
    stdin?: Readable,
    tty = false,
  ) {
    return this.execRaw(target, command, signal, timeoutMs, stdin, tty);
  }
}

describe("kubernetes raw exec backpressure", () => {
  it("kubernetes-export-backpressure", async () => {
    let stdout: PassThrough | undefined;
    let written = 0;
    const socket = execSocket();
    const gate = deferred();
    const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      const out = args[4];
      const err = args[5];
      const status = args[8];
      if (!(out instanceof PassThrough)) throw new Error("stdout is not a stream");
      stdout = out;
      void writeChunks(out, 64, (bytes) => {
        written += bytes;
      }).then(() => {
        err?.write(Buffer.from("tail"));
        status?.({ status: "Success" });
      });
      return asExecSocket(socket);
    });
    const marks: number[] = [];
    let offset = 0;
    let sawTail = false;
    let exit = -1;
    const consuming = (async () => {
      let stalled = false;
      for await (const event of providerFor({}, exec).execute(
        computer,
        { argv: ["tar"] },
        context,
      )) {
        if (event.type === "exit") exit = event.code;
        else if (event.type === "stderr") {
          if (event.data.includes("tail")) sawTail = true;
        } else {
          offset = takeMarks(event.data, offset, marks);
          if (!stalled) {
            stalled = true;
            await gate.promise;
          }
        }
      }
    })();
    try {
      await vi.waitFor(() => {
        expect(stdout?.isPaused()).toBe(true);
        expect(socket.pause).toHaveBeenCalled();
      });
      const stream = stdout;
      if (!stream) throw new Error("missing stdout");
      const buffered = stream.readableLength + stream.writableLength;
      const entered = written - buffered;
      // The reader may already hold the first chunk. Everything else the stream has
      // emitted is still queued, and a paused stream keeps the rest out of the queue.
      expect(buffered).toBeGreaterThan(0);
      expect(entered).toBeGreaterThanOrEqual(STDOUT_BOUND_BYTES - 2 * STDOUT_CHUNK_BYTES);
      expect(entered).toBeLessThanOrEqual(STDOUT_BOUND_BYTES);
      expect(stream.isPaused()).toBe(true);
      expect(offset).toBeGreaterThan(0);
      expect(offset).toBeLessThanOrEqual(STDOUT_BOUND_BYTES);
      expect(socket.resume).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
    }
    await consuming;
    expect(offset).toBe(64 * STDOUT_CHUNK_BYTES);
    expect(marks).toEqual(Array.from({ length: 64 }, (_, index) => index));
    expect(sawTail).toBe(true);
    expect(exit).toBe(0);
    expect(socket.resume).toHaveBeenCalled();
  });

  it("releases a paused exec when the reader throws", async () => {
    let stdout: PassThrough | undefined;
    const socket = execSocket();
    const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      const out = args[4];
      if (!(out instanceof PassThrough)) throw new Error("stdout is not a stream");
      stdout = out;
      void writeChunks(out, 16, () => {});
      return asExecSocket(socket);
    });
    const consuming = (async () => {
      for await (const event of providerFor({}, exec).execute(
        computer,
        { argv: ["tar"] },
        context,
      )) {
        if (event.type === "stdout") throw new Error("reader failed");
      }
    })();
    await expect(consuming).rejects.toThrow("reader failed");
    expect(socket.pause).toHaveBeenCalled();
    expect(socket.resume).toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalled();
    expect(stdout?.destroyed).toBe(true);
  });

  it.each([
    ["abort", 130, "command aborted\n"],
    ["timeout", 124, "command timed out after 1000 ms\n"],
  ] as const)("stops a paused exec on %s", async (mode, code, message) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const controller = new AbortController();
      const socket = execSocket();
      const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
        const out = args[4];
        if (!(out instanceof PassThrough)) throw new Error("stdout is not a stream");
        const chunk = Buffer.alloc(STDOUT_CHUNK_BYTES, 1);
        for (let index = 0; index < 16; index += 1) out.write(chunk);
        return asExecSocket(socket);
      });
      const events: ProcessEvent[] = [];
      for await (const event of providerFor({}, exec).execute(
        computer,
        { argv: ["sleep", "30"], timeoutMs: 1_000 },
        { ...context, signal: controller.signal },
      )) {
        events.push(event);
        if (event.type === "stdout") {
          if (mode === "abort") controller.abort();
          else await vi.advanceTimersByTimeAsync(11_000);
        }
      }
      expect(events.map((event) => event.type)).toEqual(["stdout", "stderr", "exit"]);
      expect(events[1]).toEqual({ type: "stderr", data: message });
      expect(events[2]).toEqual({ type: "exit", code });
      expect(socket.pause).toHaveBeenCalled();
      expect(socket.resume).toHaveBeenCalled();
      expect(socket.close).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts stderr and the exit code while stdout is paused", async () => {
    let stdout: PassThrough | undefined;
    const statusGate = deferred();
    const socket = execSocket();
    const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      const out = args[4];
      const err = args[5];
      const status = args[8];
      if (!(out instanceof PassThrough)) throw new Error("stdout is not a stream");
      stdout = out;
      const chunk = Buffer.alloc(STDOUT_CHUNK_BYTES, 2);
      for (let index = 0; index < 9; index += 1) out.write(chunk);
      void statusGate.promise.then(() => {
        err?.write(Buffer.from("warn"));
        status?.({
          status: "Failure",
          details: { causes: [{ reason: "ExitCode", message: "9" }] },
        });
      });
      return asExecSocket(socket);
    });
    const gate = deferred();
    const events: ProcessEvent[] = [];
    const consuming = (async () => {
      let stalled = false;
      for await (const event of providerFor({}, exec).execute(
        computer,
        { argv: ["tar"] },
        context,
      )) {
        events.push(event);
        if (event.type === "stdout" && !stalled) {
          stalled = true;
          await gate.promise;
        }
      }
    })();
    try {
      await vi.waitFor(() => expect(stdout?.isPaused()).toBe(true));
      statusGate.resolve();
    } finally {
      gate.resolve();
    }
    await consuming;
    const stdoutBytes = events
      .filter((event) => event.type === "stdout")
      .reduce((sum, event) => sum + event.data.length, 0);
    expect(stdoutBytes).toBe(9 * STDOUT_CHUNK_BYTES);
    expect(events.some((event) => event.type === "stderr" && event.data === "warn")).toBe(true);
    expect(events.at(-1)).toEqual({ type: "exit", code: 9 });
  });

  it.each([false, true])(
    "does not deadlock when stdin is open and stdout is paused (tty %s)",
    async (tty) => {
      const stdin = new PassThrough();
      const received: Buffer[] = [];
      const socket = execSocket();
      const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
        const out = args[4];
        const input = args[6];
        const status = args[8];
        if (!(out instanceof PassThrough)) throw new Error("stdout is not a stream");
        input?.on("data", (chunk: Buffer) => received.push(Buffer.from(chunk)));
        input?.on("end", () => status?.({ status: "Success" }));
        const chunk = Buffer.alloc(STDOUT_CHUNK_BYTES, 4);
        for (let index = 0; index < 16; index += 1) out.write(chunk);
        return asExecSocket(socket);
      });
      const provider = new OpenExec(
        {},
        {
          core: {} as KubernetesSandboxSdk["core"],
          exec: { exec },
        },
      );
      let bytes = 0;
      const gate = deferred();
      const consuming = (async () => {
        let stalled = false;
        for await (const event of provider.run(
          computer,
          ["cat"],
          context.signal,
          60_000,
          stdin,
          tty,
        )) {
          if (event.type !== "stdout") continue;
          bytes += event.data.byteLength;
          if (!stalled) {
            stalled = true;
            await gate.promise;
          }
        }
      })();
      try {
        await vi.waitFor(() => expect(exec).toHaveBeenCalled());
        const stream = exec.mock.calls[0]?.[4];
        if (!(stream instanceof PassThrough)) throw new Error("stdout is not a stream");
        await vi.waitFor(() => expect(stream.isPaused()).toBe(true));
        expect(stdin.write(Buffer.from("hello"))).toBe(true);
        stdin.end();
      } finally {
        gate.resolve();
      }
      await consuming;
      expect(Buffer.concat(received).toString()).toBe("hello");
      expect(bytes).toBe(16 * STDOUT_CHUNK_BYTES);
      expect(socket.resume).toHaveBeenCalled();
    },
  );

  it.each([
    ["abort", 130, "command aborted\n"],
    ["timeout", 124, "command timed out after 1000 ms\n"],
  ] as const)("preserves %s during the pod probe after a 503", async (mode, code, message) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const controller = new AbortController();
      const probeStarted = deferred();
      const readNamespacedPod = vi.fn(() => {
        probeStarted.resolve();
        return deferred<V1Pod>().promise;
      });
      const exec = vi.fn().mockRejectedValue(new Error("Unexpected server response: 503"));
      const result = collectEvents(
        providerFor({ readNamespacedPod }, exec).execute(
          computer,
          { argv: ["true"], timeoutMs: 1_000 },
          { ...context, signal: controller.signal },
        ),
      );
      await probeStarted.promise;
      if (mode === "abort") controller.abort();
      else await vi.advanceTimersByTimeAsync(11_000);
      expect(await result).toEqual([
        { type: "stderr", data: message },
        { type: "exit", code },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns exit code 1 and stderr when the connection closes before status", async () => {
    const socket = execSocket();
    const exec = vi.fn(async () => asExecSocket(socket));
    const events: ProcessEvent[] = [];
    const consuming = (async () => {
      for await (const event of providerFor({}, exec).execute(
        computer,
        { argv: ["true"] },
        context,
      ))
        events.push(event);
    })();
    await vi.waitFor(() => expect(socket.onclose).toBeTypeOf("function"));
    socket.onclose?.({ code: 1000, reason: "stream closed" });
    await consuming;
    expect(exec).toHaveBeenCalledOnce();
    expect(events).toEqual([
      {
        type: "stderr",
        data: "Kubernetes exec connection closed before the command reported a status (close code 1000): stream closed\n",
      },
      { type: "exit", code: 1 },
    ]);
  });

  it.each(["status-then-close", "close-then-status"] as const)(
    "delivers buffered stdout when %s arrives while the source is paused",
    async (order) => {
      const chunks = 12;
      const socket = execSocket();
      let stdout: PassThrough | undefined;
      let reportStatus: (() => void) | undefined;
      const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
        const out = args[4];
        const status = args[8];
        if (!(out instanceof PassThrough)) throw new Error("stdout is not a stream");
        stdout = out;
        reportStatus = () => status?.({ status: "Success" });
        return asExecSocket(socket);
      });
      const marks: number[] = [];
      let offset = 0;
      const events: ProcessEvent[] = [];
      const gate = deferred();
      const consuming = (async () => {
        let stalled = false;
        for await (const event of providerFor({}, exec).execute(
          computer,
          { argv: ["tar"] },
          context,
        )) {
          events.push(event);
          if (event.type !== "stdout") continue;
          offset = takeMarks(event.data, offset, marks);
          if (!stalled) {
            stalled = true;
            await gate.promise;
          }
        }
      })();
      try {
        await vi.waitFor(() => expect(typeof socket.onclose).toBe("function"));
        const stream = stdout;
        const status = reportStatus;
        if (!stream || !status) throw new Error("missing stdout");
        for (let index = 0; index < chunks; index += 1) {
          const chunk = Buffer.alloc(STDOUT_CHUNK_BYTES);
          chunk[0] = index;
          stream.write(chunk);
        }
        stream.end();
        if (order === "close-then-status") socket.onclose?.();
        status();
        if (order === "status-then-close") socket.onclose?.();
        await vi.waitFor(() => {
          expect(stream.isPaused()).toBe(true);
          expect(offset).toBeGreaterThan(0);
        });
        expect(stream.readableLength + stream.writableLength).toBeGreaterThan(0);
        expect(offset).toBeLessThan(chunks * STDOUT_CHUNK_BYTES);
        expect(socket.resume).not.toHaveBeenCalled();
      } finally {
        gate.resolve();
      }
      await consuming;
      expect(offset).toBe(chunks * STDOUT_CHUNK_BYTES);
      expect(marks).toEqual(Array.from({ length: chunks }, (_, index) => index));
      expect(events.at(-1)).toEqual({ type: "exit", code: 0 });
      if (order === "status-then-close") {
        expect(events.some((event) => event.type === "stderr")).toBe(false);
      }
    },
  );

  it("aborts while a status is waiting on paused stdout", async () => {
    const controller = new AbortController();
    const socket = execSocket();
    const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      const out = args[4];
      const status = args[8];
      if (!(out instanceof PassThrough)) throw new Error("stdout is not a stream");
      const chunk = Buffer.alloc(STDOUT_CHUNK_BYTES, 5);
      for (let index = 0; index < 12; index += 1) out.write(chunk);
      out.end();
      status?.({ status: "Success" });
      return asExecSocket(socket);
    });
    const events: ProcessEvent[] = [];
    for await (const event of providerFor({}, exec).execute(
      computer,
      { argv: ["tar"] },
      { ...context, signal: controller.signal },
    )) {
      events.push(event);
      if (event.type === "stdout") controller.abort();
    }
    expect(events.at(-2)).toEqual({ type: "stderr", data: "command aborted\n" });
    expect(events.at(-1)).toEqual({ type: "exit", code: 130 });
  });

  it("delivers a real client-node exec when status follows a paused stdout", async () => {
    const frameBytes = 4 * 1024;
    const total = STDOUT_BOUND_BYTES + 8 * 1024;
    const server = new WebSocketServer({
      port: 0,
      handleProtocols: (protocols) =>
        protocols.has("v5.channel.k8s.io") ? "v5.channel.k8s.io" : false,
    });
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("missing port");
    server.on("connection", (socket) => {
      const payload = Buffer.alloc(frameBytes, 9);
      for (let sent = 0; sent < total; sent += frameBytes) {
        const size = Math.min(frameBytes, total - sent);
        const framed = Buffer.alloc(size + 1);
        framed[0] = 1;
        payload.copy(framed, 1, 0, size);
        socket.send(framed);
      }
      const status = Buffer.from(JSON.stringify({ status: "Success" }));
      const framed = Buffer.alloc(status.length + 1);
      framed[0] = 3;
      status.copy(framed, 1);
      socket.send(framed);
    });
    const config = new KubeConfig();
    config.loadFromClusterAndUser(
      { name: "local", server: `http://127.0.0.1:${address.port}`, skipTLSVerify: true },
      { name: "user" },
    );
    const client = new Exec(config);
    let stdout: PassThrough | undefined;
    const original = client.exec.bind(client);
    const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
      const out = args[4];
      if (out instanceof PassThrough) stdout = out;
      return original(...args);
    });
    const gate = deferred();
    let bytes = 0;
    let exit = -1;
    const consuming = (async () => {
      let stalled = false;
      for await (const event of providerFor({}, exec).execute(
        computer,
        { argv: ["tar"] },
        context,
      )) {
        if (event.type === "exit") exit = event.code;
        if (event.type !== "stdout") continue;
        bytes += event.data.length;
        if (!stalled) {
          stalled = true;
          await gate.promise;
        }
      }
    })();
    try {
      await vi.waitFor(() => expect(stdout?.isPaused()).toBe(true));
      expect(bytes).toBeGreaterThan(0);
      expect(bytes).toBeLessThanOrEqual(STDOUT_BOUND_BYTES);
    } finally {
      gate.resolve();
      await consuming;
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
    expect(bytes).toBe(total);
    expect(exit).toBe(0);
  });
});
