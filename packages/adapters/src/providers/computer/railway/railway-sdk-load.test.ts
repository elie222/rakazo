import type * as Railway from "railway";
import { describe, expect, it, vi } from "vitest";
import { RailwaySandboxProvider } from "./railway-sandbox.js";

describe("RailwaySandboxProvider lazy SDK loading", () => {
  it("clears the cached SDK promise when loading fails so a later call can retry", async () => {
    let attempts = 0;
    const connect = vi.fn(async () => ({
      id: "sbx-1",
      status: async () => "RUNNING",
    }));
    const loadSdk = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient load failure");
      return {
        Sandbox: { connect, get: connect },
        RailwayError: class extends Error {},
        SandboxNotFoundError: class extends Error {},
      } as unknown as typeof Railway;
    };

    const provider = new RailwaySandboxProvider(
      {
        token: "tok-1",
        projectId: "proj-1",
        environmentId: "env-1",
      },
      loadSdk,
    );
    const computer = {
      id: "sbx-1",
      botId: "bot-a",
      kind: "railway" as const,
      providerId: "railway",
      providerRef: "sbx-1",
    };
    const context = {
      operationId: "op-1",
      traceId: "trace-1",
      spaceId: "space-1",
      userId: "user-1",
      signal: new AbortController().signal,
    };

    await expect(provider.isRunning(computer, context)).rejects.toThrow("transient load failure");
    await expect(provider.isRunning(computer, context)).resolves.toBeTypeOf("boolean");
    expect(attempts).toBe(2);
    expect(connect).toHaveBeenCalledOnce();
  });
});
