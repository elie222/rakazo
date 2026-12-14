import { contentKeyProviderFromEnv, unwrapEnvFromKeyManager } from "@autobots/adapters";
import { createDb } from "@autobots/db";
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
  if (link) {
    process.stdout.write(`${link.href}\n`);
  } else {
    process.stderr.write("First-account setup is closed for this deployment.\n");
    process.exitCode = 1;
  }
} finally {
  await prisma.$disconnect();
  await pool.end();
}
