import { contentKeyProviderFromEnv, unwrapEnvFromKeyManager } from "@rakazo/adapters";
import { createDb } from "@rakazo/db";
import { issueFirstAccountLink } from "../auth/first-account-link.js";
import { loadEnv } from "../env.js";

await unwrapEnvFromKeyManager();
const env = loadEnv();
if (!env.firstAccountSetup) {
  throw new Error("Configure first-account setup before generating a link");
}
const { prisma, pool } = createDb(env.databaseUrl, { keyProvider: contentKeyProviderFromEnv() });
try {
  const link = await issueFirstAccountLink(prisma, new URL(env.webOrigin).origin);
  process.stdout.write(`${link.href}\n`);
} finally {
  await prisma.$disconnect();
  await pool.end();
}
