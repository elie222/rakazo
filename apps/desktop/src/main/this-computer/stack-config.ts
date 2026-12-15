import { createHash } from "node:crypto";
import type { LocalStackDeps } from "./local-stack.js";

export const STACK_HOST_CONFIG_FILE = ".desktop-host-config";

export function desktopServerEnv(
  stackEnv: ReadonlyMap<string, string>,
  runtime: "docker" | "native",
) {
  const calls = stackEnv.get("PHONE_CALLS_ENABLED") ?? "true";
  return {
    // A process variable would shadow Compose's expansion of the env-file assignment.
    ...(runtime === "docker" && calls.includes("$") ? {} : { PHONE_CALLS_ENABLED: calls }),
    // Content stays on this computer, under its own disk encryption; a lost key
    // would otherwise lose every conversation. Existing ciphertext still reads.
    CONTENT_ENCRYPTION: "off",
    // The owner can use model and tool servers on this computer.
    MCP_ALLOW_PRIVATE_ENDPOINT: "true",
  };
}

export function hostConfigIdentity(
  host: LocalStackDeps["hostComputer"],
  env: ReadonlyMap<string, string>,
  source: string,
) {
  const server = desktopServerEnv(env, "docker");
  // Interpolation can depend on other assignments, their order and quoting.
  const composeSource = server.PHONE_CALLS_ENABLED === undefined ? source : undefined;
  return createHash("sha256").update(JSON.stringify({ host, server, composeSource })).digest("hex");
}
