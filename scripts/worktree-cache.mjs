import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";

function textFilesEqual(a, b) {
  if (!existsSync(a) || !existsSync(b)) return false;
  return (
    readFileSync(a, "utf8").replace(/\r\n/g, "\n") ===
    readFileSync(b, "utf8").replace(/\r\n/g, "\n")
  );
}

const copyOptions =
  process.platform === "win32"
    ? { recursive: true }
    : { recursive: true, mode: constants.COPYFILE_FICLONE };

function prismaVersionsMatch(mainDbPackage, worktreeDbPackage) {
  const mainPkgPath = path.join(mainDbPackage, "package.json");
  const worktreePkgPath = path.join(worktreeDbPackage, "package.json");
  if (!existsSync(mainPkgPath) || !existsSync(worktreePkgPath)) return false;
  try {
    const mainDeps = JSON.parse(readFileSync(mainPkgPath, "utf8")).dependencies ?? {};
    const worktreeDeps = JSON.parse(readFileSync(worktreePkgPath, "utf8")).dependencies ?? {};
    return (
      mainDeps.prisma === worktreeDeps.prisma &&
      mainDeps["@prisma/client"] === worktreeDeps["@prisma/client"]
    );
  } catch {
    return false;
  }
}

/**
 * Copy the main checkout's generated Prisma client when the schema and Prisma versions match.
 * Returns true if the worktree now has a fresh generated client, false if generation is needed.
 */
export function copyPrismaClientFromMain(mainCheckout, worktreeRoot) {
  if (!mainCheckout || mainCheckout === worktreeRoot) return false;
  const mainDb = path.join(mainCheckout, "packages/db");
  const worktreeDb = path.join(worktreeRoot, "packages/db");
  const worktreeSchema = path.join(worktreeDb, "prisma/schema.prisma");
  const worktreeClient = path.join(worktreeDb, "src/generated/prisma/client.ts");
  if (!existsSync(worktreeSchema)) return false;
  if (
    existsSync(worktreeClient) &&
    statSync(worktreeClient).mtimeMs >= statSync(worktreeSchema).mtimeMs
  ) {
    return true;
  }

  const mainSchema = path.join(mainDb, "prisma/schema.prisma");
  const mainGenerated = path.join(mainDb, "src/generated/prisma");
  const mainClient = path.join(mainGenerated, "client.ts");
  if (!existsSync(mainClient) || !existsSync(mainSchema)) return false;
  if (statSync(mainClient).mtimeMs < statSync(mainSchema).mtimeMs) return false;
  if (!textFilesEqual(mainSchema, worktreeSchema)) return false;
  if (!prismaVersionsMatch(mainDb, worktreeDb)) return false;

  const destination = path.join(worktreeDb, "src/generated/prisma");
  const parent = path.dirname(destination);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(path.join(parent, ".prisma-copy-"));
  const stagedDir = path.join(staging, "prisma");
  try {
    cpSync(mainGenerated, stagedDir, copyOptions);
    rmSync(destination, { recursive: true, force: true });
    renameSync(stagedDir, destination);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Seed a fresh worktree's Vite dependency cache from the main checkout when pnpm-lock.yaml matches.
 */
export function copyViteCacheFromMain(mainCheckout, worktreeRoot) {
  if (!mainCheckout || mainCheckout === worktreeRoot) return false;
  const worktreeWebModules = path.join(worktreeRoot, "apps/web/node_modules");
  const destination = path.join(worktreeWebModules, ".vite");
  if (!existsSync(worktreeWebModules) || existsSync(destination)) return false;
  const source = path.join(mainCheckout, "apps/web/node_modules/.vite");
  if (!existsSync(source)) return false;
  if (
    !textFilesEqual(
      path.join(mainCheckout, "pnpm-lock.yaml"),
      path.join(worktreeRoot, "pnpm-lock.yaml"),
    )
  )
    return false;

  const staging = mkdtempSync(path.join(worktreeWebModules, ".vite-copy-"));
  const stagedDir = path.join(staging, "vite");
  try {
    cpSync(source, stagedDir, copyOptions);
    renameSync(stagedDir, destination);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
