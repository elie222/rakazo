import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ConnectionSetupError } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { cliEnv, stopProcessTree } from "../../../cli-models/cli-process.js";
import { ownerCliEnvironment } from "../../../cli-models/owner-cli-profile.js";
import { withCliPath } from "./cli-environment.js";

/** The CLI owns the OAuth exchange. Only its Google link and the member's answer cross the UI. */
export async function signInOwner(
  home: string,
  authorize: (url: string) => Promise<string>,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const child = spawn("agy", ["acp", "--gemini-dir", join(home, ".gemini"), "--login"], {
    cwd: home,
    env: ownerCliEnvironment(home, withCliPath(cliEnv(process.env))),
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const stop = () => stopProcessTree(child);
  signal.addEventListener("abort", stop, { once: true });
  const lines = createInterface({ input: child.stdout });
  let closed = false;
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", () =>
      reject(new ConnectionSetupError("Could not start Antigravity sign-in.")),
    );
    child.stdin.on("error", () => reject(new ConnectionSetupError("Antigravity sign-in ended.")));
    child.once("close", (code) => {
      closed = true;
      if (code === 0 && child.stdin.writableEnded) resolve();
      else reject(new ConnectionSetupError("Antigravity sign-in did not finish. Start again."));
    });
  });
  try {
    const answer = async () => {
      for await (const line of lines) {
        const url = URL.parse(line.trim());
        if (url?.origin !== "https://accounts.google.com" || url.username || url.password) continue;
        const code = (await authorize(url.href)).trim();
        signal.throwIfAborted();
        if (closed) return;
        if (!code || code.length > 8192 || /[\r\n\0]/.test(code)) {
          throw new ClientError("BAD_REQUEST", "Paste the authorization code or callback URL.");
        }
        child.stdin.end(`${code}\n`);
        return;
      }
      throw new ConnectionSetupError("Antigravity did not provide a Google sign-in link.");
    };
    await Promise.all([done, answer()]);
  } finally {
    signal.removeEventListener("abort", stop);
    lines.close();
    stop();
  }
}
