import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "@rakazo/core";
import type { Pool, PrismaClient } from "@rakazo/db";

export type CliRunResult = { status: number; stdout: string; stderr: string };

function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

export async function runCliMain(
  metaUrl: string,
  run: (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<CliRunResult>,
): Promise<void> {
  if (!isMainModule(metaUrl)) return;
  const result = await run(process.argv.slice(2), process.env);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) process.exitCode = result.status;
}

export async function runCliWithDb(
  db: { prisma: PrismaClient; pool: Pool },
  work: () => Promise<string>,
): Promise<CliRunResult> {
  try {
    const stdout = await work();
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: 1,
      stdout: "",
      stderr: `${errorMessage(error)}\n`,
    };
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
}
