import type { BrowserEgressRoute } from "@rakazo/adapter-kit";
import { BROWSER_EGRESS_BROWSER_PATH, BrowserEgressHosts } from "@rakazo/contracts";
import { deadlineSignal, withAbort } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { browserEgressTickets } from "../devices/transport/browser-egress-ticket.js";
import {
  BROWSER_EGRESS_RUN_TRIGGERS,
  browserEgressApproval,
  browserEgressBotScope,
} from "./browser-egress-access.js";
import { userDeviceForwardSecret } from "./host/user-device-gateway.js";
import type { UserDeviceGateway } from "./host/user-device-protocol.js";

const PREPARE_TIMEOUT_MS = 2_000;

type RouteRun = {
  botId: string;
  id: string;
  userId: string;
  spaceId: string;
  trigger: string;
};

export type BrowserEgressRouteIssuer = (input: {
  run: RouteRun;
  fence: number;
  setting: unknown;
  signal: AbortSignal;
}) => Promise<BrowserEgressRoute | undefined>;

export function browserEgressRouteIssuer(
  prisma: PrismaClient,
  devices: UserDeviceGateway | undefined,
  webOrigin: string,
  encryptionKey: string,
): BrowserEgressRouteIssuer | undefined {
  const relay = URL.parse(BROWSER_EGRESS_BROWSER_PATH, webOrigin);
  if (!devices || relay?.protocol !== "https:") return undefined;
  relay.protocol = "wss:";
  const tickets = browserEgressTickets(userDeviceForwardSecret(encryptionKey));

  return async ({ run, fence, setting: raw, signal }) => {
    const setting = browserEgressApproval(raw);
    if (!setting || !BROWSER_EGRESS_RUN_TRIGGERS.includes(run.trigger)) return undefined;
    const online = deadlineSignal(PREPARE_TIMEOUT_MS, signal);
    const check = async () => {
      const eligible = await runAsSystem("check browser route ownership", () =>
        prisma.bot.findFirst({
          where: {
            id: run.botId,
            ...browserEgressBotScope(run.userId),
            ...(run.trigger === "follow_up" && {
              runs: {
                some: { id: run.id, sourceMessage: { role: "user", authorUserId: run.userId } },
              },
            }),
          },
          select: { id: true },
        }),
      );
      online.throwIfAborted();
      if (!eligible || !(await devices.connected(run.userId, setting.deviceId))) return false;
      online.throwIfAborted();
      for await (const value of devices.request(
        run.userId,
        {
          method: "browserEgressStatus",
          botId: run.botId,
          runId: run.id,
          approvedHosts: setting.hosts,
        },
        online,
        setting.deviceId,
      )) {
        const approved = BrowserEgressHosts.safeParse(value).data;
        return !!approved && setting.hosts.every((host) => approved.includes(host));
      }
      return false;
    };
    try {
      if (!(await withAbort(check(), online))) return undefined;
    } catch {
      signal.throwIfAborted();
      getLogger().warn("browser_routing.preflight_failed", { stage: "desktop approval" });
      return undefined;
    }
    return {
      relay: relay.href,
      hosts: setting.hosts,
      ticket: tickets.sign({
        kind: "browser",
        ...setting,
        userId: run.userId,
        spaceId: run.spaceId,
        botId: run.botId,
        runId: run.id,
        fence,
      }),
    };
  };
}
