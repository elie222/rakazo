import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const describeFast = process.env.VERIFY_PROVIDERS ? describe.skip : describe;
const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const composeDir = path.resolve(repoRoot, "infra/compose");
const smokeScripts = readdirSync(composeDir)
  .filter((name) => name.endsWith(".smoke.sh"))
  .sort();

let activeSmokes = 0;
const smokeQueue: (() => void)[] = [];
const MAX_CONCURRENT_SMOKES = 2;

async function runSmokeScript(script: string) {
  if (activeSmokes >= MAX_CONCURRENT_SMOKES) {
    await new Promise<void>((resolve) => {
      smokeQueue.push(resolve);
    });
  }
  activeSmokes += 1;
  try {
    return await new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn("bash", [script], {
          cwd: repoRoot,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", reject);
        child.on("close", (status) => {
          resolve({ status, stdout, stderr });
        });
      },
    );
  } finally {
    activeSmokes -= 1;
    smokeQueue.shift()?.();
  }
}

describeFast("compose installer smoke scripts", () => {
  it("finds compose installer smoke scripts", () => {
    expect(smokeScripts.length).toBeGreaterThan(0);
  });

  it.concurrent.each(smokeScripts)(
    "passes infra/compose/%s",
    async (scriptName) => {
      const script = path.join(composeDir, scriptName);
      const result = await runSmokeScript(script);
      expect(result.status, result.stderr || result.stdout).toBe(0);
    },
    120_000,
  );
});
