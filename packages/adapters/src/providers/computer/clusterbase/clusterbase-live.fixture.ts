import type { SandboxClient } from "@clusterbase/sdk";
import { pollUntil } from "@rakazo/core";
import { ClusterbaseSandbox } from "./clusterbase-sandbox.js";

// A dropped create reply can precede the reservation becoming visible.
export async function cleanupTestDesktop(client: SandboxClient, key: string) {
  const signal = AbortSignal.timeout(125_000);
  await pollUntil(
    async () => {
      try {
        return await client.getByKey(key, { signal });
      } catch (error) {
        const { SandboxError } = await import("@clusterbase/sdk");
        if (error instanceof SandboxError && error.code === "not_found") return undefined;
        throw error;
      }
    },
    { signal, timeoutMs: 15_000, intervalMs: 500, onTimeout: () => undefined },
  );
  await new ClusterbaseSandbox(client).deleteMachine(
    { provider: "clusterbase", machineId: key },
    signal,
  );
}
