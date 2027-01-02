import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export function withCliPath(env: Record<string, string>) {
  const cliBinDir = join(homedir(), ".antigravity", "antigravity", "bin");
  const pathKey =
    process.platform === "win32" && !("PATH" in env) && "Path" in env ? "Path" : "PATH";
  const currentPath = env[pathKey] ?? "";
  const parts = currentPath.split(delimiter).filter(Boolean);
  return parts.includes(cliBinDir)
    ? env
    : { ...env, [pathKey]: [...parts, cliBinDir].join(delimiter) };
}
