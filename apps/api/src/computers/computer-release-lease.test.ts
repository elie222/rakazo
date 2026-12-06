import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { appHandler, handle } from "../router-test-support.js";

const actor = {
  spaceId: "workspace-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
} satisfies Actor;

function setup(currentLease: string) {
  const sandbox = { setScreenControl: vi.fn().mockResolvedValue(undefined) };
  const jobs = {
    enqueue: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
  };
  const events = {
    releaseUserControl: vi.fn().mockResolvedValue(true),
    answerTakeoverRequest: vi.fn().mockResolvedValue(true),
  };
  const prisma = {
    bot: {
      findFirst: vi.fn().mockResolvedValue({
        id: "bot-1",
        screenGeneration: 2,
        thread: { id: "thread-1" },
        computer: {
          id: "computer-1",
          spaceId: "workspace-1",
          screenGeneration: 3,
          kind: "docker",
          scope: "team",
          state: "running",
          providerRef: "sandbox-ref-1",
          homeKey: "home-1",
          controlHolder: "user",
          controlLeaseId: currentLease,
          controlLeaseExpiresAt: new Date("2999-01-01T00:00:00Z"),
          controlBotId: "bot-1",
          controlUserId: "user-1",
        },
      }),
    },
    computer: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    run: { findFirst: vi.fn().mockResolvedValue({ id: "run-1", userId: "user-1" }) },
  } as unknown as PrismaClient;
  const deps = {
    prisma,
    sandbox,
    jobs,
    events,
    env: { webOrigin: "http://127.0.0.1:5173", sandboxProvider: "docker" },
    dataDir: "/tmp/rakazo-router-test",
  } as unknown as RouterDeps;
  const handler = appHandler(deps);
  const release = (input: { reason: "done" | "skipped"; leaseId: string }) =>
    handle(
      handler,
      new Request("http://127.0.0.1/rpc/computer/release", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { botId: "bot-1", ...input } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
  return { sandbox, jobs, events, release };
}

describe.each(["done", "skipped"] as const)("computer/release with reason %s", (reason) => {
  it("changes nothing when it names a lease that has been replaced", async () => {
    const { sandbox, jobs, events, release } = setup("lease-2");
    const response = await release({ reason, leaseId: "lease-1" });
    expect(response.status).toBe(200);
    expect(sandbox.setScreenControl).not.toHaveBeenCalled();
    expect(events.releaseUserControl).not.toHaveBeenCalled();
    expect(events.answerTakeoverRequest).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("ends the named lease and answers the bot when it is still current", async () => {
    const { events, release } = setup("lease-1");
    const response = await release({ reason, leaseId: "lease-1" });
    expect(response.status).toBe(200);
    expect(events.releaseUserControl).toHaveBeenCalledWith(
      expect.objectContaining({ leaseId: "lease-1", reason }),
    );
    expect(events.answerTakeoverRequest).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", reason }),
    );
  });

  it("does not answer the bot when the named lease ended during the release", async () => {
    const { events, release } = setup("lease-1");
    events.releaseUserControl.mockResolvedValue(false);
    const response = await release({ reason, leaseId: "lease-1" });
    expect(response.status).toBe(200);
    expect(events.answerTakeoverRequest).not.toHaveBeenCalled();
  });
});
