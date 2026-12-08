import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { browserEgressTickets } from "../devices/transport/browser-egress-ticket.js";
import { browserEgressRouteIssuer } from "./browser-egress-run.js";
import { userDeviceForwardSecret } from "./host/user-device-gateway.js";
import type { UserDeviceGateway } from "./host/user-device-protocol.js";

const secret = "test-browser-routing-key";
const origin = "https://app.example.test";
const setting = { deviceId: "device-example", hosts: ["www.example.com"] };
const run = {
  id: "run-example",
  userId: "user-example",
  spaceId: "space-example",
  botId: "bot-example",
  trigger: "routine",
};
const input = { run, setting, fence: 3, signal: new AbortController().signal };
const prisma = {
  bot: { findFirst: async () => ({ id: run.botId }) },
} as unknown as PrismaClient;

function routing(connected: boolean, approved: string[], db = prisma) {
  const gateway: UserDeviceGateway = {
    connected: async () =>
      connected ? { deviceId: setting.deviceId, name: "Test computer", platform: "linux" } : null,
    list: async () => [],
    pairedSince: async () => null,
    async *request<T>(...[userId, request, , deviceId]: Parameters<UserDeviceGateway["request"]>) {
      expect(userId).toBe(run.userId);
      expect(deviceId).toBe(setting.deviceId);
      expect(request.method).toBe("browserEgressStatus");
      yield approved as T;
    },
  };
  return browserEgressRouteIssuer(db, gateway, origin, secret)!;
}

it("keeps a scheduled run on cloud routing if the selected desktop is offline", async () => {
  await expect(routing(false, setting.hosts)(input)).resolves.toBeUndefined();
});

it("requires the selected desktop to have already approved every requested site", async () => {
  await expect(routing(true, ["other.example.com"])(input)).resolves.toBeUndefined();
});

it("requires a message from the owner on a follow-up run", async () => {
  const findFirst = vi.fn(async () => null);
  const db = { bot: { findFirst } } as unknown as PrismaClient;
  const followUp = { ...input, run: { ...run, trigger: "follow_up" } };
  await expect(routing(true, setting.hosts, db)(followUp)).resolves.toBeUndefined();
  expect(findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        runs: { some: { id: run.id, sourceMessage: { role: "user", authorUserId: run.userId } } },
      }),
    }),
  );
});

it("ties a routine's desktop credential to the run, attempt and approved sites", async () => {
  const route = await routing(true, setting.hosts)(input);
  expect(route?.relay).toBe("wss://app.example.test/api/devices/browser-egress");
  expect(
    browserEgressTickets(userDeviceForwardSecret(secret)).verify(`Bearer ${route?.ticket}`),
  ).toMatchObject({
    kind: "browser",
    runId: run.id,
    userId: run.userId,
    spaceId: run.spaceId,
    botId: run.botId,
    deviceId: setting.deviceId,
    fence: input.fence,
    hosts: setting.hosts,
  });
});
