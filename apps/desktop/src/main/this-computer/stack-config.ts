import { createHash } from "node:crypto";
import type { LocalStackDeps } from "./local-stack.js";

export const STACK_HOST_CONFIG_FILE = ".desktop-host-config";

export function desktopServerEnv(stackEnv: ReadonlyMap<string, string>) {
  return {
    PHONE_CALLS_ENABLED: stackEnv.get("PHONE_CALLS_ENABLED") ?? "true",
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
) {
  return createHash("sha256")
    .update(JSON.stringify({ host, server: desktopServerEnv(env) }))
    .digest("hex");
}
