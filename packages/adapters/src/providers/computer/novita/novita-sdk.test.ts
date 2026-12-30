import { SandboxRateLimitError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type { DesktopSandbox, Novita } from "novita-sandbox";
import { RateLimitError, SandboxNotFoundError, TimeoutError } from "novita-sandbox";
import { describe, expect, it, vi } from "vitest";
import type { RemoteDesktopSdk } from "../../../computers/sandbox/remote-desktop-sandbox.js";
import type { NovitaApi } from "./novita-sandbox.js";
import {
  destroyNovitaComputer,
  novitaDesktop,
  novitaSdk,
  pauseNovitaComputer,
} from "./novita-sandbox.js";

function fixture() {
  const handle = {
    wait: vi.fn(async () => ({ exitCode: 0, stdout: "done", stderr: "" })),
    kill: vi.fn(async () => true),
    disconnect: vi.fn(async () => undefined),
    stdout: "partial",
  };
  const source = {
    sandboxId: "test-computer",
    commands: { run: vi.fn(async () => handle) },
    files: {
      read: vi.fn(async () => new Uint8Array([1, 2, 3])),
      write: vi.fn(async () => undefined),
      list: vi.fn(async () => []),
      getInfo: vi.fn(async () => ({ size: 3 })),
    },
  };
  const pause = vi.fn(async () => undefined);
  const desktop = novitaDesktop(source as unknown as DesktopSandbox, pause);
  return { handle, source, desktop, pause };
}

async function runWithFakeTimers<T>(work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    const pending = work();
    const settled = pending.catch(() => undefined);
    await vi.runAllTimersAsync();
    await settled;
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

describe("Novita SDK translation", () => {
  it("safety-pauses an uncertain command start even when no handle was received", async () => {
    const { desktop, source, pause, handle } = fixture();
    source.commands.run.mockRejectedValueOnce(new TimeoutError("start event timed out"));
    await expect(desktop.commands.run("side-effect", {})).rejects.toMatchObject({
      name: "SandboxUnsafeStopError",
    });
    expect(pause).toHaveBeenCalledOnce();
    expect(handle.kill).not.toHaveBeenCalled();
    expect(source.commands.run).toHaveBeenCalledOnce();
  });

  it("passes shell options and waits for the native command handle", async () => {
    const { desktop, source, handle } = fixture();
    const signal = new AbortController().signal;
    const options = { signal, timeoutMs: 42, cwd: "/workspace", envs: { NAME: "test" } };
    await expect(desktop.commands.run("echo test", options)).resolves.toEqual({
      exitCode: 0,
      stdout: "done",
      stderr: "",
    });
    expect(source.commands.run).toHaveBeenCalledWith("echo test", {
      background: true,
      timeoutMs: 42,
      cwd: "/workspace",
      envs: { NAME: "test" },
    });
    expect(handle.kill).not.toHaveBeenCalled();
  });

  it("does not start commands or file requests with an already-aborted signal", async () => {
    const { desktop, source } = fixture();
    const signal = AbortSignal.abort(new Error("canceled"));
    await expect(desktop.commands.run("side-effect", { signal })).rejects.toThrow("canceled");
    await expect(desktop.files.read("file", { format: "bytes", signal })).rejects.toThrow(
      "canceled",
    );
    await expect(
      desktop.files.write([{ path: "file", data: new ArrayBuffer(0) }], { signal }),
    ).rejects.toThrow("canceled");
    expect(source.commands.run).not.toHaveBeenCalled();
    expect(source.files.read).not.toHaveBeenCalled();
    expect(source.files.write).not.toHaveBeenCalled();
  });

  it("retries novitaSdk lazy loading after a transient load failure", async () => {
    const getInfo = vi.fn(async () => ({ state: "running" }));
    let attempts = 0;
    const sdk = novitaSdk("fake-key", undefined, async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("sdk load failed");
      return {
        sandbox: { getInfo },
      } as unknown as NovitaApi;
    });
    const options = { apiKey: "fake-key", signal: new AbortController().signal };
    await expect(sdk.isRunning!("box-1", options)).rejects.toThrow("sdk load failed");
    await expect(sdk.isRunning!("box-1", options)).resolves.toBe(true);
    expect(attempts).toBe(2);
  });

  it("kills a command when canceled during execution and reports exit 130", async () => {
    const { desktop, handle } = fixture();
    const controller = new AbortController();
    const finish = deferred<{ exitCode: number; stdout: string; stderr: string }>();
    handle.wait.mockImplementation(() => finish.promise);
    handle.kill.mockImplementation(async () => {
      finish.resolve({ exitCode: 0, stdout: "done", stderr: "" });
      return true;
    });
    const pending = desktop.commands.run("long-command", { signal: controller.signal });
    await vi.waitFor(() => expect(handle.wait).toHaveBeenCalled());
    controller.abort();
    await expect(pending).resolves.toEqual({
      exitCode: 130,
      stdout: "partial",
      stderr: "command aborted\n",
    });
    expect(handle.kill).toHaveBeenCalledOnce();
  });

  it("kills a command canceled before the start response arrives", async () => {
    const { desktop, source, handle } = fixture();
    const controller = new AbortController();
    source.commands.run.mockImplementationOnce(async () => {
      controller.abort();
      return handle;
    });
    await expect(
      desktop.commands.run("long-command", { signal: controller.signal }),
    ).resolves.toMatchObject({ exitCode: 130 });
    expect(handle.kill).toHaveBeenCalledOnce();
  });

  it("surfaces a failed cancellation rather than claiming the remote process stopped", async () => {
    const { desktop, source, handle } = fixture();
    const controller = new AbortController();
    source.commands.run.mockImplementationOnce(async () => {
      controller.abort();
      return handle;
    });
    handle.kill.mockRejectedValue(new Error("kill unavailable"));
    await expect(
      runWithFakeTimers(() => desktop.commands.run("long-command", { signal: controller.signal })),
    ).rejects.toThrow("computer was paused");
  });

  it("terminates a command on a native deadline before returning the timeout", async () => {
    const { desktop, handle } = fixture();
    const deadline = new TimeoutError("deadline_exceeded: command timeout");
    handle.wait.mockRejectedValueOnce(deadline);
    await expect(desktop.commands.run("long-command", { timeoutMs: 42 })).rejects.toBe(deadline);
    expect(handle.kill).toHaveBeenCalledOnce();
    expect(handle.disconnect).toHaveBeenCalledOnce();
  });

  it("terminates a command after a broken stream without replaying it", async () => {
    const { desktop, handle, source } = fixture();
    const failure = new Error("connection reset");
    handle.wait.mockRejectedValueOnce(failure);
    await expect(desktop.commands.run("side-effect", {})).rejects.toBe(failure);
    expect(handle.kill).toHaveBeenCalledOnce();
    expect(source.commands.run).toHaveBeenCalledOnce();
  });

  it("retries a failed command kill without waiting for a stuck stream", async () => {
    const { desktop, handle, pause } = fixture();
    const controller = new AbortController();
    handle.wait.mockImplementation(() => new Promise(() => undefined));
    handle.kill.mockRejectedValueOnce(new Error("temporary failure")).mockResolvedValueOnce(true);
    await expect(
      runWithFakeTimers(() => {
        const pending = desktop.commands.run("long-command", { signal: controller.signal });
        controller.abort();
        return pending;
      }),
    ).resolves.toMatchObject({ exitCode: 130 });
    expect(handle.kill).toHaveBeenCalledTimes(2);
    expect(pause).not.toHaveBeenCalled();
  });

  it("escalates repeated kill failures to pause even when the command stream never settles", async () => {
    const { desktop, handle, pause } = fixture();
    const controller = new AbortController();
    handle.wait.mockImplementation(() => new Promise(() => undefined));
    handle.kill.mockRejectedValue(new Error("kill unavailable"));
    await expect(
      runWithFakeTimers(() => {
        const pending = desktop.commands.run("long-command", { signal: controller.signal });
        controller.abort();
        return pending;
      }),
    ).rejects.toThrow("computer was paused");
    expect(handle.kill).toHaveBeenCalledTimes(3);
    expect(pause).toHaveBeenCalledOnce();
    expect(handle.disconnect).toHaveBeenCalledOnce();
  });

  it("reports an unconfirmed stop when both termination and pause fail", async () => {
    const { desktop, source, handle, pause } = fixture();
    const controller = new AbortController();
    source.commands.run.mockImplementationOnce(async () => {
      controller.abort();
      return handle;
    });
    handle.kill.mockRejectedValue(new Error("kill unavailable"));
    pause.mockRejectedValue(new Error("pause unavailable"));
    await expect(
      runWithFakeTimers(() => desktop.commands.run("long-command", { signal: controller.signal })),
    ).rejects.toThrow("may still be running");
    expect(handle.kill).toHaveBeenCalledTimes(3);
    expect(pause).toHaveBeenCalledOnce();
  });

  it("passes file bytes through the SDK without unsupported signal options", async () => {
    const { desktop, source } = fixture();
    const signal = new AbortController().signal;
    await expect(desktop.files.read("file", { format: "bytes", signal })).resolves.toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(source.files.read).toHaveBeenCalledWith("file", { format: "bytes" });
  });
});

describe("Novita stop confirmation", () => {
  function control() {
    const sandbox = {
      pause: vi.fn(async () => true),
      getInfo: vi.fn(async () => ({ state: "paused" })),
      kill: vi.fn(),
    };
    return { sandbox, client: { sandbox } as unknown as Pick<Novita, "sandbox"> };
  }

  it("accepts a lost pause acknowledgement only after verifying paused state", async () => {
    const { client, sandbox } = control();
    sandbox.pause.mockRejectedValueOnce(new Error("response lost"));
    await expect(pauseNovitaComputer(client, "computer")).resolves.toBeUndefined();
    expect(sandbox.getInfo).toHaveBeenCalledWith("computer");
    expect(sandbox.pause).toHaveBeenCalledOnce();
    expect(sandbox.pause).toHaveBeenCalledWith("computer", { sync: true });
  });

  it("retries conflicting and still-running pause responses", async () => {
    const { client, sandbox } = control();
    sandbox.pause.mockResolvedValueOnce(false);
    sandbox.getInfo.mockResolvedValueOnce({ state: "running" });
    await runWithFakeTimers(() => pauseNovitaComputer(client, "computer"));
    expect(sandbox.pause).toHaveBeenCalledTimes(2);
    expect(sandbox.getInfo).toHaveBeenCalledTimes(2);
  });

  it("fails after bounded retries without deleting saved data", async () => {
    const { client, sandbox } = control();
    sandbox.getInfo.mockResolvedValue({ state: "running" });
    await expect(runWithFakeTimers(() => pauseNovitaComputer(client, "computer"))).rejects.toThrow(
      "may still be running",
    );
    expect(sandbox.pause).toHaveBeenCalledTimes(3);
    expect(sandbox.kill).not.toHaveBeenCalled();
  });

  it("treats an already deleted computer as stopped", async () => {
    const { client, sandbox } = control();
    sandbox.pause.mockRejectedValueOnce(new SandboxNotFoundError("gone"));
    await expect(pauseNovitaComputer(client, "computer")).resolves.toBeUndefined();
    expect(sandbox.getInfo).not.toHaveBeenCalled();
  });
});

describe("Novita rate limits", () => {
  function sdkWithApi() {
    const api = {
      desktop: { create: vi.fn(), connect: vi.fn() },
      sandbox: {
        setTimeout: vi.fn(async () => undefined),
        pause: vi.fn(async () => true),
        getInfo: vi.fn(async () => ({ state: "running" })),
        kill: vi.fn(async () => true),
      },
    };
    const sdk = novitaSdk("test-novita-key", undefined, async () => api as unknown as NovitaApi);
    return { api, sdk };
  }

  it("reports a rate-limited create as a computer rate limit, keeping the SDK error as cause", async () => {
    const { api, sdk } = sdkWithApi();
    const limited = new RateLimitError("429: too many requests");
    api.desktop.create.mockRejectedValueOnce(limited);
    const options = {} as Parameters<RemoteDesktopSdk["create"]>[1];
    const error = await sdk.create("template", options).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(SandboxRateLimitError);
    expect(error).toHaveProperty("cause", limited);
  });

  it("reports a rate-limited status read as a computer rate limit", async () => {
    const { api, sdk } = sdkWithApi();
    api.sandbox.getInfo.mockRejectedValueOnce(new RateLimitError("429"));
    const signal = new AbortController().signal;
    const error = await sdk.isRunning!("computer", { apiKey: "test-novita-key", signal }).catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(SandboxRateLimitError);
  });

  it("reports a rate-limited keep-alive as a computer rate limit", async () => {
    const { api, sdk } = sdkWithApi();
    api.sandbox.setTimeout.mockRejectedValueOnce(new RateLimitError("429"));
    const error = await sdk.keepAlive!("computer", {
      apiKey: "test-novita-key",
      timeoutMs: 1000,
    }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(SandboxRateLimitError);
  });

  it("reports a pause refused by rate limits on every attempt as a rate limit", async () => {
    const { api, sdk } = sdkWithApi();
    api.sandbox.pause.mockRejectedValue(new RateLimitError("429"));
    const error = await runWithFakeTimers(() =>
      sdk.pause("computer", { apiKey: "test-novita-key" }),
    ).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(SandboxRateLimitError);
  });

  it("keeps an unconfirmed deletion an unsafe stop when the SDK rate-limits it", async () => {
    const { api, sdk } = sdkWithApi();
    api.sandbox.kill.mockRejectedValue(new RateLimitError("429"));
    api.sandbox.getInfo.mockResolvedValue({ state: "paused" });
    await expect(
      runWithFakeTimers(() => sdk.kill("computer", { apiKey: "test-novita-key" })),
    ).rejects.toMatchObject({
      name: "SandboxUnsafeStopError",
    });
  });

  it("leaves other SDK failures unchanged", async () => {
    const { api, sdk } = sdkWithApi();
    const failure = new Error("fetch failed");
    api.sandbox.getInfo.mockRejectedValueOnce(failure);
    const signal = new AbortController().signal;
    await expect(sdk.isRunning!("computer", { apiKey: "test-novita-key", signal })).rejects.toBe(
      failure,
    );
  });
});

describe("Novita destruction confirmation", () => {
  function control() {
    const sandbox = {
      kill: vi.fn(async () => true),
      getInfo: vi.fn(async () => ({ state: "paused" })),
      pause: vi.fn(async () => true),
    };
    return { sandbox, client: { sandbox } as unknown as Pick<Novita, "sandbox"> };
  }

  it("confirms deletion without resuming the computer", async () => {
    const { client, sandbox } = control();
    sandbox.getInfo.mockRejectedValueOnce(new SandboxNotFoundError("gone"));
    await expect(destroyNovitaComputer(client, "computer")).resolves.toBe(true);
    expect(sandbox.kill).toHaveBeenCalledOnce();
    expect(sandbox.pause).not.toHaveBeenCalled();
  });

  it("treats an already deleted computer as an idempotent success", async () => {
    const { client, sandbox } = control();
    sandbox.kill.mockResolvedValueOnce(false);
    await expect(destroyNovitaComputer(client, "computer")).resolves.toBe(false);
    expect(sandbox.getInfo).not.toHaveBeenCalled();
  });

  it("recognizes deletion after losing the response", async () => {
    const { client, sandbox } = control();
    sandbox.kill.mockRejectedValueOnce(new Error("response lost"));
    sandbox.getInfo.mockRejectedValueOnce(new SandboxNotFoundError("gone"));
    await expect(destroyNovitaComputer(client, "computer")).resolves.toBe(true);
    expect(sandbox.kill).toHaveBeenCalledOnce();
  });

  it("retries deletion then pauses a computer whose deletion remains unconfirmed", async () => {
    const { client, sandbox } = control();
    sandbox.kill.mockRejectedValue(new Error("delete unavailable"));
    await expect(
      runWithFakeTimers(() => destroyNovitaComputer(client, "computer")),
    ).rejects.toThrow("paused instead");
    expect(sandbox.kill).toHaveBeenCalledTimes(3);
    expect(sandbox.pause).toHaveBeenCalledOnce();
  });
});
