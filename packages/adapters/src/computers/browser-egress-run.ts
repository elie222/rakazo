import type { BrowserEgressRoute } from "@rakazo/adapter-kit";
import { BROWSER_EGRESS_BROWSER_PATH, BrowserEgressHosts } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { browserEgressTickets } from "../devices/transport/browser-egress-ticket.js";
import {
  BROWSER_EGRESS_RUN_TRIGGERS,
  browserEgressBotScope,
  browserEgressSetting,
} from "./browser-egress-access.js";
import { userDeviceForwardSecret } from "./host/user-device-gateway.js";
import type { UserDeviceGateway } from "./host/user-device-protocol.js";

const PREPARE_TIMEOUT_MS = 2_000;
const ROUTE_LIFETIME_MS = 60 * 60 * 1000;

type RouteRun = {
  botId: string;
  id: string;
  userId: string;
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
    const setting = browserEgressSetting(raw);
    if (!setting || !BROWSER_EGRESS_RUN_TRIGGERS.includes(run.trigger)) return undefined;
    const eligible = await runAsSystem("check browser route ownership", () =>
      prisma.bot.findFirst({
        where: { id: run.botId, ...browserEgressBotScope(run.userId) },
        select: { id: true },
      }),
    );
    if (!eligible || !(await devices.connected(run.userId, setting.deviceId))) return undefined;

    const online = deadlineSignal(PREPARE_TIMEOUT_MS, signal);
    try {
      let approved: string[] | undefined;
      for await (const value of devices.request(
        run.userId,
        { method: "browserEgressStatus", botId: run.botId, runId: run.id },
        online,
        setting.deviceId,
      )) {
        approved = BrowserEgressHosts.safeParse(value).data;
        break;
      }
      if (!approved || !setting.hosts.every((host) => approved.includes(host))) return undefined;
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
    const expiresAt = Date.now() + ROUTE_LIFETIME_MS;
    return {
      expiresAt,
      relay: relay.href,
      hosts: setting.hosts,
      ticket: tickets.sign({
        kind: "browser",
        ...setting,
        userId: run.userId,
        botId: run.botId,
        runId: run.id,
        fence,
        expiresAt,
      }),
    };
  };
}
