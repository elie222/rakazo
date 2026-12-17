import { timingSafeEqual } from "node:crypto";
import { totalmem } from "node:os";
import type { LocalComputerSizing } from "@rakazo/adapter-kit";
import { sandboxKindCapabilities, sandboxKindsWhere } from "@rakazo/adapters";
import type { LocalComputerResourcesState } from "@rakazo/contracts";
import {
  LOCAL_SETTINGS_TOKEN_HEADER,
  LocalComputerResourcesRequestSchema,
  localSizingAllowed,
} from "@rakazo/contracts";
import {
  LOCAL_COMPUTER_HOST_PATH,
  LOCAL_COMPUTER_RESOURCES_PATH,
} from "@rakazo/contracts/local-settings";
import { LOCAL_SIGNUP_COOKIE, localSignupKey } from "@rakazo/core/node/local-signup";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  activeLocalComputerMemoryWhere,
  deploymentModelChangesScope,
  localComputerMemoryChargeGb,
  Prisma,
  resolveLocalComputerDefaults,
  resolveLocalComputerOverride,
  runAsSystem,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { Hono } from "hono";
import { parse } from "hono/utils/cookie";
import { parseJson, readBoundedBody } from "../http/http-body.js";

export function validLocalSettingsToken(
  expected: string | undefined,
  supplied: string | undefined,
): boolean {
  return Boolean(
    expected &&
      supplied &&
      /^[a-f0-9]{64}$/.test(expected) &&
      /^[a-f0-9]{64}$/.test(supplied) &&
      timingSafeEqual(Buffer.from(expected), Buffer.from(supplied)),
  );
}

/** Accepts a signup only from the desktop app's own window, the one place its cookie is set. */
export function localSignupAdmitter(stackToken: string) {
  const expected = localSignupKey(stackToken);
  return (headers: Headers | undefined) =>
    validLocalSettingsToken(
      expected,
      parse(headers?.get("cookie") ?? "", LOCAL_SIGNUP_COOKIE)[LOCAL_SIGNUP_COOKIE],
    );
}

/** Aggregates only: no computer or bot identity leaves the server. */
async function localResourceState(
  prisma: PrismaClient,
  sizing?: LocalComputerSizing,
): Promise<LocalComputerResourcesState> {
  return runAsSystem("read local computer resources", async () => {
    const [settings, computers] = await Promise.all([
      prisma.deploymentSettings.findUnique({
        where: { id: "default" },
        select: { localResources: true },
      }),
      prisma.computer.findMany({
        where: activeLocalComputerMemoryWhere(
          sandboxKindsWhere((capabilities) => capabilities.localResources === true),
        ),
        select: {
          scope: true,
          state: true,
          localMemoryGb: true,
          bots: {
            where: { archivedAt: null, computer: { scope: "dedicated" } },
            select: { id: true, localResources: true },
            take: 1,
          },
        },
      }),
    ]);
    const { defaults } = resolveLocalComputerDefaults(settings, sizing);
    let inheritedCount = 0;
    let overriddenMemoryGb = 0;
    let reservedMemoryGb = 0;
    let retainedMemoryGb = 0;
    for (const computer of computers) {
      const chargeGb = localComputerMemoryChargeGb(computer.localMemoryGb, sizing?.memoryGb);
      reservedMemoryGb += chargeGb;
      if (computer.state === "error" || computer.state === "quarantined") {
        // Only confirmed cleanup releases these reservations. Changing defaults cannot resize them.
        retainedMemoryGb += chargeGb;
        continue;
      }
      // A checkpoint can return a suspending computer to running without restarting it.
      const override = resolveLocalComputerOverride(computer.scope, computer.bots[0], sizing);
      if (override) overriddenMemoryGb += localComputerMemoryChargeGb(override.memoryGb);
      else inheritedCount += 1;
    }
    return {
      defaults,
      inheritedCount,
      overriddenMemoryGb,
      reservedMemoryGb,
      hostMemoryGb: Math.round(totalmem() / 1024 ** 3),
      ...(retainedMemoryGb > 0 ? { retainedMemoryGb } : {}),
    };
  });
}

/** Native host choice uses a local OS capability, never an app account. */
export function mountLocalComputerHost(
  app: Hono,
  deps: {
    token?: string;
    sandboxProvider?: string;
    prisma: PrismaClient;
    sizing?: LocalComputerSizing;
    events?: Pick<ThreadEvents, "publishSpaceChange">;
  },
) {
  const offersHostComputer = sandboxKindCapabilities(deps.sandboxProvider).offersHostComputer;
  const offersLocalResources =
    sandboxKindCapabilities(deps.sandboxProvider).localResources === true;
  // A choice saved under an earlier provider would hand new bots a computer nothing can run.
  if (!offersHostComputer) {
    void bestEffort(
      "clear a host computer choice this provider cannot offer",
      runAsSystem("clear an unavailable computer host choice", () =>
        deps.prisma.deploymentSettings.updateMany({
          where: { computerHost: "this-mac" },
          data: { computerHost: null },
        }),
      ),
    );
  }
  // Only the native main process holds this token. Public sessions never authorize these routes.
  app.post(LOCAL_COMPUTER_HOST_PATH, async (c) => {
    c.header("cache-control", "no-store");
    if (!validLocalSettingsToken(deps.token, c.req.header(LOCAL_SETTINGS_TOKEN_HEADER))) {
      return c.json({ error: "Local settings are unavailable" }, 401);
    }
    if (!offersHostComputer) return c.json({ error: "Unavailable" }, 403);
    const body = await readBoundedBody(c.req.raw, 1024);
    if (body === null) return c.json({ error: "Request too large" }, 413);
    let computerHost: unknown;
    try {
      computerHost = JSON.parse(body).computerHost;
    } catch {
      /* invalid JSON */
    }
    if (computerHost !== "docker" && computerHost !== "this-mac") {
      return c.json({ error: "Invalid computer host" }, 400);
    }
    const selected = computerHost;
    await runAsSystem("locally authorized computer host choice", () =>
      deps.prisma.deploymentSettings.upsert({
        where: { id: "default" },
        create: { id: "default", computerHost: selected },
        update: { computerHost: selected },
      }),
    );
    return c.json({ ok: true });
  });
  app.post(LOCAL_COMPUTER_RESOURCES_PATH, async (c) => {
    c.header("cache-control", "no-store");
    if (!validLocalSettingsToken(deps.token, c.req.header(LOCAL_SETTINGS_TOKEN_HEADER))) {
      return c.json({ error: "Local settings are unavailable" }, 401);
    }
    if (!offersLocalResources) return c.json({ error: "Unavailable" }, 403);
    const body = await readBoundedBody(c.req.raw, 1024);
    if (body === null) return c.json({ error: "Request too large" }, 413);
    const request = LocalComputerResourcesRequestSchema.safeParse(parseJson(body));
    if (!request.success) return c.json({ error: "Invalid local resources" }, 400);
    if (request.data.resources !== undefined) {
      const resources = request.data.resources;
      if (resources !== null && !localSizingAllowed(resources, deps.sizing))
        return c.json({ error: "Invalid local resources" }, 400);
      const localResources = resources ?? Prisma.DbNull;
      await runAsSystem("locally authorized local computer resources", () =>
        deps.prisma.deploymentSettings.upsert({
          where: { id: "default" },
          create: { id: "default", localResources },
          update: { localResources },
        }),
      );
      await deps.events?.publishSpaceChange?.(deploymentModelChangesScope, "localResources");
    }
    return c.json(await localResourceState(deps.prisma, deps.sizing));
  });
  // Old native clients must fail closed rather than select a profile implicitly.
  app.all("/api/desktop-settings/rpc/*", (c) => c.json({ error: "Unavailable" }, 403));
}
