import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { sendAsUser } from "./thread-send.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "owner@example.test",
  isDeploymentOwner: true,
};

describe("sendAsUser", () => {
  it("refuses a send whose expectedUserId differs from the signed-in account as a ClientError", async () => {
    const refused = sendAsUser({} as never, actor, {
      botId: "bot-1",
      text: "hello",
      expectedUserId: "user-2",
    });
    await expect(refused).rejects.toBeInstanceOf(ClientError);
    await expect(refused).rejects.toMatchObject({
      kind: "FORBIDDEN",
      message: "You're signed in to a different account now.",
    });
  });
});
