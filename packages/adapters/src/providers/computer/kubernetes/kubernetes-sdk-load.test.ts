import type * as KubernetesClient from "@kubernetes/client-node";
import { describe, expect, it, vi } from "vitest";
import { KubernetesSandboxProvider } from "./kubernetes-sandbox.js";

describe("KubernetesSandboxProvider lazy SDK loading", () => {
  it("clears the cached SDK promise when loading fails so a later call can retry", async () => {
    let attempts = 0;
    const readPod = vi.fn(async () => ({
      status: {
        phase: "Running",
        conditions: [{ type: "Ready", status: "True" }],
      },
    }));
    const loadSdk = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient load failure");
      return {
        CoreV1Api: class {},
        Exec: class {},
        KubeConfig: class {
          loadFromDefault() {}
          loadFromString() {}
          makeApiClient() {
            return {
              readNamespacedPod: readPod,
            };
          }
        },
        createConfiguration: () => ({}),
        Observable: { from: (value: unknown) => value },
      } as unknown as typeof KubernetesClient;
    };

    const provider = new KubernetesSandboxProvider(
      { namespace: "default", computerImage: "example/image:latest" },
      undefined,
      loadSdk,
    );
    const computer = {
      id: "pod-1",
      botId: "bot-a",
      kind: "kubernetes" as const,
      providerId: "kubernetes",
      providerRef: "pod-1",
    };
    const context = {
      operationId: "op-1",
      traceId: "trace-1",
      spaceId: "space-1",
      userId: "user-1",
      signal: new AbortController().signal,
    };

    await expect(provider.isRunning(computer, context)).rejects.toThrow("transient load failure");
    await expect(provider.isRunning(computer, context)).resolves.toBe(true);
    expect(attempts).toBe(2);
    expect(readPod).toHaveBeenCalledOnce();
  });
});
