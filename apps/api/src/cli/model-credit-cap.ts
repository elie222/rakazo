// Operator control: model-credit-cap.js set <email> <total-usd> | clear|status <email>
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contentKeyProviderFromEnv, unwrapEnvFromKeyManager } from "@rakazo/adapters";
import { errorMessage } from "@rakazo/core";
import { createDb, modelCreditCapStatus, runAsSystem, setModelCreditCap } from "@rakazo/db";
import { loadEnv } from "../env.js";

export async function runModelCreditCap(
  args: readonly string[],
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ status: number; stdout: string; stderr: string }> {
  const [action, address, dollars, ...extra] = args;
  const validAmount = dollars !== undefined && /^(?:0|[1-9]\d{0,4})(?:\.\d{1,6})?$/.test(dollars);
  const [whole = "0", fraction = ""] = (dollars ?? "").split(".");
  const capMicros = validAmount
    ? BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"))
    : null;
  if (
    !address ||
    extra.length ||
    (action !== "set" && action !== "clear" && action !== "status") ||
    (action === "set" ? capMicros === null || capMicros > 10_000_000_000n : dollars !== undefined)
  ) {
    return {
      status: 2,
      stdout: "",
      stderr: "Usage: model-credit-cap.js set <email> <total-usd> | clear|status <email>\n",
    };
  }

  const rawEnv: NodeJS.ProcessEnv = { ...sourceEnv };
  await unwrapEnvFromKeyManager(rawEnv);
  const env = loadEnv(rawEnv);
  const { prisma, pool } = createDb(env.databaseUrl, {
    keyProvider: contentKeyProviderFromEnv(rawEnv),
  });
  try {
    const stdout = await runAsSystem("manage an account's model credit cap", async () => {
      const email = address.trim().toLowerCase();
      const exact = await prisma.user.findUnique({ where: { email }, select: { id: true } });
      const matches = exact
        ? [exact]
        : await prisma.user.findMany({
            where: { email: { equals: email, mode: "insensitive" } },
            select: { id: true },
            take: 2,
          });
      const user = matches.length === 1 ? matches[0] : null;
      if (!user) throw new Error("No single account has that email");
      const status =
        action === "status"
          ? await modelCreditCapStatus(prisma, user.id)
          : await setModelCreditCap(prisma, user.id, action === "clear" ? null : capMicros);
      const usd = (micros: bigint) => `$${(Number(micros) / 1_000_000).toFixed(6)}`;
      return `Cap: ${status.capMicros === null ? "none" : usd(status.capMicros)}\nRecorded committed (including holds): ${usd(status.committedMicros)}\nRemaining: ${status.remainingMicros === null ? "unlimited by cap" : usd(status.remainingMicros)}\nUsage before per-user credit journaling is excluded.\n`;
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: 1,
      stdout: "",
      stderr: `${errorMessage(error)}\n`,
    };
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const result = await runModelCreditCap(process.argv.slice(2), process.env);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) process.exitCode = result.status;
}
