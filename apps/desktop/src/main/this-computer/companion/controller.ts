import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { release, userInfo } from "node:os";
import path from "node:path";
import { forkNode } from "@rakazo/core/node/node-process";
import { DEFAULT_LOCAL_WEB_URL } from "../../setup/setup-config.js";
import { runDocker } from "../docker-cli.js";
import { stackExists } from "../docker-move.js";
import { readStackToken, readStackWebUrl, resolveImageTag, stackDir } from "../local-stack.js";
import { nativeStackEligible, readServerBundle } from "../mac-runtime.js";
import { DOCKER_IMPORTED, NativeStackController } from "../native-stack.js";
import { proveNativeStack } from "../stack-identity-request.js";
import { localRegistration } from "./auth.js";
import type { Host } from "./protocol.js";

/** No renderer-supplied paths, URLs, download overrides or Docker migrations. */
export async function createHost(resourcesPath: string): Promise<Host | null> {
  if (!nativeStackEligible({ platform: process.platform, arch: process.arch, release: release() }))
    return null;
  const bundle = await readServerBundle({ resourcesPath, packaged: true });
  if (!bundle?.download || !/^\d+\.\d+\.\d+$/.test(bundle.version)) return null;
  const user = userInfo();
  if (user.uid === 0) return null;
  const dir = stackDir(path.join(user.homedir, "Library", "Application Support", "Rakazo"));
  if (stackExists(dir, existsSync).dockerStack && !existsSync(path.join(dir, DOCKER_IMPORTED)))
    return null;
  // An older Electron host may predate the directory lock. Never reclaim a
  // live authenticated listener as a crashed launch.
  const saved = await readStackWebUrl(dir, "");
  const token = saved && (await readStackToken(dir));
  if (token && (await proveNativeStack(saved, token, AbortSignal.timeout(2000)))) return null;
  const imageTag = resolveImageTag({ version: bundle.version, packaged: true });
  const controller = new NativeStackController({
    stackDir: dir,
    resourceDir: path.join(resourcesPath, "stack"),
    localWebUrl: saved || DEFAULT_LOCAL_WEB_URL,
    serverBundle: bundle,
    imageTag,
    env: {
      HOME: user.homedir,
      USER: user.username,
      LOGNAME: user.username,
      TMPDIR: process.env.TMPDIR,
    },
    uid: user.uid,
    run: runDocker,
    forkNode,
    exists: existsSync,
    randomHex: (bytes) => randomBytes(bytes).toString("hex"),
    fetch: (url, init) => fetch(url, init),
    probe: async (url, signal, token) => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
      return (await proveNativeStack(url, token, deadline))?.imageTag ?? null;
    },
  });
  return {
    async start() {
      if (controller.state().phase !== "ready" && (await controller.start()).phase !== "ready")
        return null;
      return (await controller.matchesDesiredStack()) ? controller.webUrl() : null;
    },
    async registration(account, signal) {
      if (controller.state().phase !== "ready") return "failed";
      const token = await readStackToken(dir);
      if (!token || signal.aborted) return "failed";
      return localRegistration(
        controller.webUrl(),
        imageTag,
        token,
        account,
        AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      );
    },
    async stop() {
      await controller.stop();
    },
  };
}
