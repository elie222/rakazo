import { createHash, randomBytes } from "node:crypto";
import type { JobPublisher } from "@autobots/adapter-kit";
import type { Actor, PageAbility, PageAppInstall } from "@autobots/contracts";
import {
  approvedPageAbilities,
  knownPageAbilities,
  PAGE_APP_TOKEN,
  PAGE_APP_TOKEN_PREFIX,
  PageIconColorSchema,
} from "@autobots/contracts";
import { ClientError } from "@autobots/core";
import type { Page, PrismaClient } from "@autobots/db";
import { IsolationError, requireMembership, runAsSystem } from "@autobots/db";
import { actorFromMembership } from "../auth/request-session.js";

/** Enough for every device someone keeps; a runaway client stops here. */
const MAX_APPS_PER_USER = 50;
const LAST_USED_RESOLUTION_MS = 60 * 60_000;
const UNUSED_APP_GRACE_MS = 60 * 60_000;

export class TooManyPageAppsError extends ClientError {
  constructor() {
    super("CONFLICT", `You can install up to ${MAX_APPS_PER_USER} page apps`, "TOO_MANY_PAGE_APPS");
  }
}

export function hashPageAppToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function installPageApp(
  prisma: PrismaClient,
  jobs: JobPublisher,
  actor: Actor,
  input: { pageId: string; abilities: PageAbility[] },
  sessionId?: string,
): Promise<PageAppInstall> {
  const token = `${PAGE_APP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const { appId, page } = await runAsSystem("install a page app", () =>
    prisma.$transaction(async (tx) => {
      // Serialize installs without blocking foreign-key references to the user during publication.
      await tx.$queryRaw`SELECT "id" FROM "user" WHERE "id" = ${actor.userId} FOR NO KEY UPDATE`;
      // Publication and installation must agree on the version at the time of the write.
      const [page] = await tx.$queryRaw<
        Pick<Page, "id" | "title" | "icon" | "iconColor" | "currentVersion">[]
      >`
        SELECT "id", "title", "icon", "iconColor", "currentVersion" FROM "pages"
        WHERE "id" = ${input.pageId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}
        FOR NO KEY UPDATE`;
      if (!page) throw new IsolationError();
      if ((await tx.pageApp.count({ where: { userId: actor.userId } })) >= MAX_APPS_PER_USER)
        throw new TooManyPageAppsError();
      const used = await tx.pageVersion.findUnique({
        where: { pageId_version: { pageId: page.id, version: page.currentVersion } },
        select: { abilities: true },
      });
      const created = await tx.pageApp.create({
        data: {
          pageId: page.id,
          userId: actor.userId,
          spaceId: actor.spaceId,
          sessionId,
          tokenHash: hashPageAppToken(token),
          abilities: approvedPageAbilities(input.abilities, used?.abilities ?? []),
        },
        select: { id: true },
      });
      // An app's first read marks it used; one never read had its install fail on the device.
      await jobs.enqueueIn(tx, {
        name: "page.app-unused",
        payload: { appId: created.id },
        replaceKey: `page-app-unused:${created.id}`,
        availableAt: new Date(Date.now() + UNUSED_APP_GRACE_MS),
      });
      return { appId: created.id, page };
    }),
  );
  const color = PageIconColorSchema.safeParse(page.iconColor);
  return {
    appId,
    token,
    title: page.title,
    icon: page.icon,
    iconColor: color.success ? color.data : null,
  };
}

export async function removePageApp(prisma: PrismaClient, actor: Actor, appId: string) {
  await runAsSystem("remove a page app", () =>
    prisma.pageApp.deleteMany({ where: { id: appId, userId: actor.userId } }),
  );
  return { ok: true as const };
}

export type PageAppAccess = {
  appId: string;
  pageId: string;
  abilities: PageAbility[];
  actor: Actor;
};

/**
 * The app a bearer token belongs to, acting as its owner in the Space it was installed from.
 * Null for any token that is malformed, revoked, or whose owner can no longer act there.
 */
export async function pageAppFromToken(
  prisma: PrismaClient,
  authorization: string | undefined,
  now = new Date(),
): Promise<PageAppAccess | null> {
  const token = authorization?.match(/^Bearer (\S+)$/)?.[1];
  if (!token || !PAGE_APP_TOKEN.test(token)) return null;
  const app = await runAsSystem("read a page app token", () =>
    prisma.pageApp.findUnique({
      where: { tokenHash: hashPageAppToken(token) },
      select: {
        id: true,
        pageId: true,
        spaceId: true,
        abilities: true,
        lastUsedAt: true,
        user: { select: { id: true, email: true, deactivatedAt: true } },
      },
    }),
  );
  if (!app || app.user.deactivatedAt) return null;
  const actor = await actorFromMembership(requireMembership(prisma, app.user, app.spaceId));
  if (!actor) return null;
  if (!app.lastUsedAt || now.getTime() - app.lastUsedAt.getTime() > LAST_USED_RESOLUTION_MS) {
    await runAsSystem("mark a page app used", () =>
      prisma.pageApp.updateMany({ where: { id: app.id }, data: { lastUsedAt: now } }),
    );
  }
  return {
    appId: app.id,
    pageId: app.pageId,
    abilities: knownPageAbilities(app.abilities),
    actor,
  };
}

export async function setPageAppAbilities(
  prisma: PrismaClient,
  appId: string,
  abilities: PageAbility[],
): Promise<PageAbility[]> {
  return runAsSystem("approve page app abilities", () =>
    prisma.$transaction(async (tx) => {
      const app = await tx.pageApp.findUnique({
        where: { id: appId },
        select: { pageId: true },
      });
      if (!app) throw new ClientError("NOT_FOUND", "Not Found");
      // Serialize with publication so the version stays current through the approval write.
      const [page] = await tx.$queryRaw<Pick<Page, "currentVersion">[]>`
        SELECT "currentVersion" FROM "pages" WHERE "id" = ${app.pageId} FOR NO KEY UPDATE`;
      if (!page) throw new ClientError("NOT_FOUND", "Not Found");
      const used = await tx.pageVersion.findUnique({
        where: { pageId_version: { pageId: app.pageId, version: page.currentVersion } },
        select: { abilities: true },
      });
      const approved = approvedPageAbilities(abilities, used?.abilities ?? []);
      const { count } = await tx.pageApp.updateMany({
        where: { id: appId },
        data: { abilities: approved },
      });
      if (count === 0) throw new ClientError("NOT_FOUND", "Not Found");
      return approved;
    }),
  );
}

export async function revokePageAppToken(prisma: PrismaClient, appId: string) {
  await runAsSystem("revoke a page app", () => prisma.pageApp.deleteMany({ where: { id: appId } }));
}

/** What an app shows of its page, as one value that differs whenever any of it changes. */
export async function pageAppVersion(
  prisma: PrismaClient,
  access: Pick<PageAppAccess, "pageId" | "actor">,
): Promise<string> {
  const [page, state] = await runAsSystem("read a page app's version", () =>
    Promise.all([
      prisma.page.findUnique({
        where: { id: access.pageId },
        select: { currentVersion: true, updatedAt: true, title: true, icon: true, iconColor: true },
      }),
      prisma.pageReaderState.findUnique({
        where: { pageId_userId: { pageId: access.pageId, userId: access.actor.userId } },
        select: { updatedAt: true },
      }),
    ]),
  );
  return JSON.stringify([page, state?.updatedAt ?? null]);
}
