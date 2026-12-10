import { spawn } from "node:child_process";
import { spawnPnpm } from "../../../../scripts/pnpm.mjs";

export function capturePnpm(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnPnpm(args, { stdio: ["ignore", "pipe", "inherit"], env, shell: false });
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const output = Buffer.concat(chunks).toString("utf8");
      if (code === 0) {
        resolve(output);
        return;
      }
      const detail = output.trim().slice(0, 4000);
      reject(
        new Error(
          detail
            ? `pnpm ${args.join(" ")} exited ${code}:\n${detail}`
            : `pnpm ${args.join(" ")} exited ${code}`,
        ),
      );
    });
  });
}

export function runProcess(command: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<void>((resolve, reject) => {
    const options = { stdio: "inherit", env, shell: false } as const;
    const child = command === "pnpm" ? spawnPnpm(args, options) : spawn(command, args, options);
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited ${code}`));
    });
  });
}
