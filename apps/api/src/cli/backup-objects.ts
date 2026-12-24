import { writeFile } from "node:fs/promises";
import {
  backupKeys,
  backupObjects,
  contentKeyProviderFromEnv,
  createObjectStorage,
  restoreObjects,
  unwrapEnvFromKeyManager,
} from "@rakazo/adapters";
import { createDb } from "@rakazo/db";

await unwrapEnvFromKeyManager();
const storage = createObjectStorage();
if (!storage) throw new Error("Configure object storage before copying backup objects");
const [, , mode, expected] = process.argv;
if (mode === "backup") {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const { prisma, pool, contentKeys } = createDb(process.env.DATABASE_URL, {
    keyProvider: contentKeyProviderFromEnv(),
    applicationName: "rakazo-backup",
  });
  try {
    const keys = await backupKeys(prisma, contentKeys, storage);
    const digest = await backupObjects(storage, keys, "/snapshot");
    await writeFile("/snapshot/header", `-- rakazo-objects ${digest}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
} else if (mode === "restore" && expected) {
  await restoreObjects(storage, "/snapshot", expected);
} else throw new Error("Expected backup or restore with a manifest checksum");
