import { existsSync } from "node:fs";
import { ORPCError } from "@orpc/server";
import { isMessagingEmail } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";

type AdminDeps = Pick<RouterDeps, "prisma"> & { env: Pick<RouterDeps["env"], "adminEmails"> };

export const adminSelect = {
  email: true,
  emailVerified: true,
  serverAdmin: true,
  deactivatedAt: true,
  accountTeardownStarted: true,
} as const;
type AdminAccount = Prisma.UserGetPayload<{ select: typeof adminSelect }>;
const standalone = existsSync("/run/rakazo-secrets/start");

const activeGrant = {
  serverAdmin: true,
  emailVerified: true,
  deactivatedAt: null,
  accountTeardownStarted: false,
};

export async function hasServerAdmin(prisma: PrismaClient, emails: readonly string[]) {
  if (emails.length) return true;
  return runAsSystem("check whether a server admin is configured", async () =>
    Boolean(await prisma.user.findFirst({ where: activeGrant, select: { id: true } })),
  );
}

export async function adminRecipients(prisma: PrismaClient, emails: readonly string[]) {
  const granted = await bestEffort(
    "find plugin reviewers",
    runAsSystem("find server admins for plugin review", () =>
      prisma.user.findMany({ where: activeGrant, select: { email: true } }),
    ),
  );
  return new Set([...emails, ...(granted ?? []).map((user) => user.email.toLowerCase())]);
}

export function serverAdminSetup(
  user: AdminAccount,
  admins: readonly string[],
  configured: boolean,
) {
  if (isMessagingEmail(user.email)) return undefined;
  if (isVerifiedAdmin(admins, user)) return { role: "admin" as const };
  if (!user.emailVerified && (user.serverAdmin || admins.includes(user.email.toLowerCase())))
    return { role: "verify" as const };
  return {
    role: configured ? ("member" as const) : ("unconfigured" as const),
    needsVerification: !user.emailVerified,
    standalone,
  };
}

export async function isAdmin(deps: AdminDeps, userId: string): Promise<boolean> {
  const admins = deps.env.adminEmails ?? [];
  const user = await deps.prisma.user.findUnique({
    where: { id: userId },
    select: adminSelect,
  });
  return isVerifiedAdmin(admins, user);
}

export function isVerifiedAdmin(admins: readonly string[], user: AdminAccount | null): boolean {
  return Boolean(
    user?.emailVerified &&
      !user.deactivatedAt &&
      !user.accountTeardownStarted &&
      (user.serverAdmin || admins.includes(user.email.toLowerCase())),
  );
}

export async function requireAdmin(deps: AdminDeps, userId: string): Promise<void> {
  if (!(await isAdmin(deps, userId))) throw new ORPCError("FORBIDDEN", { message: "Admins only" });
}
