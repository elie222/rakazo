import type { SCIMOptions } from "@better-auth/scim";
import { displayName, isMessagingEmail } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  AccountBeingDeletedError,
  AccountDeactivatedError,
  bootstrapSessionSpace,
} from "@rakazo/db";
import type { BetterAuthOptions } from "better-auth";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { APIError } from "better-auth/api";

/** True when the directory provisioned the personal workspace and team membership together. */
export type DirectoryEnrollment = (input: {
  userId: string;
  email: string;
  source: "oidc" | "scim";
}) => Promise<boolean>;

/**
 * The directory's word on an account, inside a SCIM request that may still fail: on or off,
 * and whether that changed it. An account kept off is reported again, so a retried request
 * can finish ending its access.
 */
export interface DirectoryAccountChange {
  userId: string;
  active: boolean;
  changed: boolean;
}

/** Shared with the main auth config so both read and write the same user field. */
export const DEACTIVATED_AT_FIELD = {
  deactivatedAt: { type: "date", required: false, input: false },
} as const satisfies NonNullable<BetterAuthOptions["user"]>["additionalFields"];

/**
 * SCIM 2.0 user provisioning for the deployment's identity provider, loaded only when the
 * operator sets a SCIM token. The token can read and write users, not groups.
 *
 * It runs as its own auth instance on the same database, because SCIM writes need database
 * transactions that sign-up and sign-in do not use. It serves only the SCIM routes and never
 * creates a session.
 *
 * A directory user whose email already has an account takes that account over without
 * changing its name or email, so the directory can turn it off. Otherwise the directory
 * creates the account. Turning a user off (or deleting it) deactivates the account and keeps
 * its content; a later create with the same external id finds it again.
 */
export async function createDirectory(
  prisma: PrismaClient,
  options: {
    token: string;
    secret: string;
    baseURL: string;
    logger?: BetterAuthOptions["logger"];
    /** The header carrying the client address the API resolved, as for the main auth config. */
    ipAddressHeader: string;
    onAccountChange: (change: DirectoryAccountChange) => void;
  },
): Promise<Directory> {
  const { scim } = await import("@better-auth/scim");
  const identity: SCIMOptions["identity"] = {
    resolveUser: async ({ resource }, { database }) => {
      const email = resource.primaryEmail.toLowerCase();
      // Messaging addresses belong to chat-app accounts; creating one is refused below.
      if (isMessagingEmail(email)) return { action: "create" };
      type Match = { id: string; emailVerified: boolean };
      // Accounts store emails lowercased. One an older release wrote with capitals is found
      // by case; two that differ only by case are a conflict for the operator to resolve.
      const exact = await database.findOne<Match>({
        model: "user",
        where: [{ field: "email", value: email }],
      });
      const [existing, other] = exact
        ? [exact]
        : await database.findMany<Match>({
            model: "user",
            where: [{ field: "email", value: email, mode: "insensitive" }],
            limit: 2,
          });
      if (other)
        throw new APIError("CONFLICT", { message: "More than one account has this email" });
      if (!existing) return { action: "create" };
      // Only a proven mailbox is the directory's person: anyone could have signed up with the
      // address first.
      if (!existing.emailVerified)
        throw new APIError("CONFLICT", { message: "An unverified account has this email" });
      return { action: "link", userId: existing.id, profile: "preserve" };
    },
    reconcileUser: async ({ userId, active }, { database }) => {
      const user = await database.findOne<{ deactivatedAt: Date | null }>({
        model: "user",
        where: [{ field: "id", value: userId }],
      });
      if (!user) return;
      const changed = active === Boolean(user.deactivatedAt);
      if (changed)
        await database.update({
          model: "user",
          where: [{ field: "id", value: userId }],
          update: { deactivatedAt: active ? null : new Date() },
        });
      if (changed || !active) options.onAccountChange({ userId, active, changed });
    },
  };
  const userData = async (user: { email?: string; name?: string }) => {
    if (user.email && isMessagingEmail(user.email))
      throw new APIError("BAD_REQUEST", { message: "Email is not available" });
    return {
      data: { ...user, ...(user.name !== undefined ? { name: displayName(user.name, "") } : {}) },
    };
  };
  return betterAuth({
    appName: "Rakazo",
    logger: options.logger,
    secret: options.secret,
    baseURL: options.baseURL,
    database: prismaAdapter(prisma, { provider: "postgresql", transaction: true }),
    // A directory's first sync sends one request per person from a few addresses. Counted per
    // process: an instance clears rows older than its own longest window, so this one must not
    // share the main auth config's table.
    rateLimit: {
      enabled: process.env.NODE_ENV === "production",
      storage: "memory",
      window: 60,
      max: 1200,
    },
    advanced: { ipAddress: { ipAddressHeaders: [options.ipAddressHeader] } },
    user: { additionalFields: DEACTIVATED_AT_FIELD },
    databaseHooks: {
      user: {
        create: { before: (user) => userData(user) },
        update: { before: (user) => userData(user) },
      },
    },
    plugins: [
      scim({
        connections: [
          {
            id: "directory",
            credentials: [
              {
                type: "bearer",
                id: "operator",
                token: options.token,
                scopes: ["scim.users.read", "scim.users.write"],
              },
            ],
          },
        ],
        identity,
      }),
    ],
  });
}

/** Serves the SCIM routes under the auth base path. */
export interface Directory {
  handler: (request: Request) => Promise<Response>;
}

export function directoryAdmission(prisma: PrismaClient, enabled: boolean | undefined) {
  /** The directory provisioned this account, so it is admitted whatever the signup policy. */
  const provisioned = async (userId: string) =>
    Boolean(enabled) &&
    Boolean(
      await prisma.scimUser.findFirst({ where: { userId, active: true }, select: { id: true } }),
    );
  /**
   * The directory created this account and nobody has signed in to it yet. Every first
   * sign-in, by any method, gives the account its workspace, so one without a workspace has
   * never been used. Its first SSO sign-in with the same verified email claims it.
   */
  const claimable = async (userId: string) => {
    if (!enabled) return false;
    const [subject, membership, user] = await Promise.all([
      prisma.scimSubject.findUnique({ where: { userId }, select: { profileSourceId: true } }),
      prisma.spaceMember.findFirst({ where: { userId }, select: { userId: true } }),
      prisma.user.findUnique({ where: { id: userId }, select: { deactivatedAt: true } }),
    ]);
    // A deactivated account takes no new login, so nothing is linked while it is off.
    return Boolean(subject?.profileSourceId) && !membership && !user?.deactivatedAt;
  };
  async function setupWorkspace(
    user: { id: string; email: string; emailVerified: boolean },
    oidc: boolean,
    enroll?: DirectoryEnrollment,
  ) {
    try {
      if (enroll && user.emailVerified) {
        const source = oidc ? "oidc" : (await provisioned(user.id)) ? "scim" : undefined;
        if (source && (await enroll({ userId: user.id, email: user.email, source }))) return;
      }
      await bootstrapSessionSpace(prisma, user);
    } catch (error) {
      if (error instanceof AccountBeingDeletedError)
        throw new APIError("CONFLICT", { code: error.code, message: error.message });
      if (error instanceof AccountDeactivatedError)
        throw new APIError("FORBIDDEN", { code: error.code, message: error.message });
      throw error;
    }
  }
  return { provisioned, claimable, setupWorkspace };
}
