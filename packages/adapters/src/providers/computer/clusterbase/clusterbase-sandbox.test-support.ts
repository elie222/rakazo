import type { Sandbox, SandboxClient } from "@clusterbase/sdk";
import { installPageBrowserCommand } from "../../../browser/page-browser-install.js";
import { ClusterbaseSandbox } from "./clusterbase-sandbox.js";

export function emulatedClusterbase() {
  let key: string | undefined;
  let status = "running";
  let vmStatus = "running";
  const desktop = {
    get initial() {
      return { status, vmStatus };
    },
    async waitUntilRunning() {
      if (status !== "running") throw new Error("Desktop is gone");
      return { status, vmStatus };
    },
    async pause() {
      vmStatus = "paused";
    },
    async resume() {
      vmStatus = "running";
    },
    async delete() {
      status = "deleted";
      return { status };
    },
    commands: {
      async run(program: string, args: string[]) {
        if (program === "flock" && args.at(-1) === installPageBrowserCommand())
          return { exitCode: 0, stdout: "" };
        if (program !== "env" || args[0] !== "--" || args[1] !== "echo")
          throw new Error("Unexpected command");
        return { exitCode: 0, stdout: `${args.slice(2).join(" ")}\n` };
      },
    },
  } as unknown as Sandbox;
  return new ClusterbaseSandbox({
    async create(options: { idempotencyKey: string }) {
      key = options.idempotencyKey;
      return desktop;
    },
    async getByKey(requested: string) {
      if (!key || requested !== key) throw new Error("Unknown desktop");
      return desktop;
    },
  } as SandboxClient);
}
