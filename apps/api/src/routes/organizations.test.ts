import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "owner@example.test",
  isDeploymentOwner: true,
};

it("invites a batch's good addresses and returns a mistyped one unsaved", async () => {
  const $transaction = vi.fn(async () => ({ id: "invite-1", created: false, send: false }));
  const client = createRouterClient(
    createRouter({
      prisma: { space: { findUnique: async () => null }, $transaction },
      env: { webOrigin: "https://app.example.test", invitationRecipientKey: "test-key" },
    } as unknown as RouterDeps),
    { context: { actor } },
  );
  const invite = (emails: string[]) =>
    client.organizations.invitations.createMany({ organizationId: "org-1", emails });

  await expect(invite(["sam@example", "ada@example.test"])).resolves.toEqual({
    failed: ["sam@example"],
    manual: [{ email: "ada@example.test", url: "https://app.example.test/join/invite-1" }],
  });
  await expect(invite(["sam@example"])).rejects.toMatchObject({ code: "INVALID_EMAIL" });
  expect($transaction).toHaveBeenCalledOnce();
});
