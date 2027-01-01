import { deadlineSignal, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";

interface SandboxStatusConfig {
  apiKey: string;
  sdk: {
    isRunning?(id: string, options: { apiKey: string; signal?: AbortSignal }): Promise<boolean>;
  };
}

export async function isSandboxAsleep(
  { apiKey, sdk }: SandboxStatusConfig,
  id: string,
  abort: AbortSignal,
): Promise<boolean> {
  if (!sdk.isRunning) return false;
  const signal = deadlineSignal(15_000, abort);
  const running = await bestEffort(
    "read computer status before connecting",
    withAbort(sdk.isRunning(id, { apiKey, signal }), signal),
  );
  return running === false;
}
