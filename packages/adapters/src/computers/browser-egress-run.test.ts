import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { browserEgressTickets } from "../devices/transport/browser-egress-ticket.js";
import { matchesBrowserEgressApproval } from "./browser-egress-access.js";
import { browserEgressRouteIssuer } from "./browser-egress-run.js";
import { userDeviceForwardSecret } from "./host/user-device-gateway.js";
import type { UserDeviceGateway } from "./host/user-device-protocol.js";

const secret = "test-browser-routing-key";
const origin = "https://app.example.test";
const setting = {
  deviceId: "device-example",
  hosts: ["www.example.com"],
  revision: "24686078-c41e-4994-bdaa-5dd3721869bd",
  consent: { expectedRevision: null, nonce: "4e951aa7-1a45-4389-acf7-979ff67be227" },
};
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

function routing(
  connected: boolean,
  approved: string[] | null,
  db = prisma,
  expectedHosts = setting.hosts,
) {
  const gateway: UserDeviceGateway = {
    connected: async () =>
      connected ? { deviceId: setting.deviceId, name: "Test computer", platform: "linux" } : null,
    list: async () => [],
    pairedSince: async () => null,
    async *request<T>(...[userId, request, , deviceId]: Parameters<UserDeviceGateway["request"]>) {
      expect(userId).toBe(run.userId);
      expect(deviceId).toBe(setting.deviceId);
      expect(request).toMatchObject({
        method: "browserEgressStatus",
        approvedHosts: expectedHosts,
        consent: setting.consent,
      });
      yield approved as T;
    },
  };
  return browserEgressRouteIssuer(db, gateway, origin, secret)!;
}

it("keeps a scheduled run on cloud routing if the selected desktop is offline", async () => {
  await expect(routing(false, setting.hosts)(input)).resolves.toBeUndefined();
});

it("keeps a run on cloud if the initial eligibility lookup exceeds the preflight budget", async () => {
  const lookup = deferred<{ id: string }>();
  const findFirst = vi.fn(() => lookup.promise);
  const db = { bot: { findFirst } } as unknown as PrismaClient;
  const timeout = new AbortController();
  const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
  try {
    const result = routing(true, setting.hosts, db)(input);
    expect(findFirst).toHaveBeenCalledOnce();
    timeout.abort();
    await expect(result).resolves.toBeUndefined();
  } finally {
    deadline.mockRestore();
    lookup.resolve({ id: run.botId });
  }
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

it("ties a routine's desktop credential to the run, attempt and approval revision", async () => {
  const route = await routing(true, setting.hosts)(input);
  expect(route?.relay).toBe("wss://app.example.test/api/devices/browser-egress");
  const ticket = browserEgressTickets(userDeviceForwardSecret(secret)).verify(
    `Bearer ${route?.ticket}`,
  );
  expect(ticket).toMatchObject({
    kind: "browser",
    runId: run.id,
    userId: run.userId,
    spaceId: run.spaceId,
    botId: run.botId,
    deviceId: setting.deviceId,
    fence: input.fence,
    hosts: setting.hosts,
    revision: setting.revision,
  });
  if (ticket?.kind !== "browser") throw new Error("Missing browser ticket");
  expect(matchesBrowserEgressApproval(setting, ticket, setting.hosts)).toBe(true);
  const reapproved = { ...setting, revision: "dce9a7d9-001e-4fc9-bce5-b751e367917c" };
  expect(matchesBrowserEgressApproval(reapproved, ticket, setting.hosts)).toBe(false);
});

it("issues an all-sites route when hosts is empty and desktop confirms it, and refuses null", async () => {
  const allSites = { ...setting, hosts: [] as string[] };
  const allSitesInput = { ...input, setting: allSites };
  await expect(routing(true, null, prisma, [])(allSitesInput)).resolves.toBeUndefined();
  const route = await routing(true, [], prisma, [])(allSitesInput);
  expect(route?.hosts).toEqual([]);
  const ticket = browserEgressTickets(userDeviceForwardSecret(secret)).verify(
    `Bearer ${route?.ticket}`,
  );
  if (ticket?.kind !== "browser") throw new Error("Missing browser ticket");
  expect(matchesBrowserEgressApproval(allSites, ticket, ["any-public-site.example"])).toBe(true);
  expect(matchesBrowserEgressApproval(setting, ticket, [])).toBe(false);
});
