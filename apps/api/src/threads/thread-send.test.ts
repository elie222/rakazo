import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { sendAsUser } from "./thread-send.js";

describe("sendAsUser", () => {
  it("refuses a send meant for another signed-in account before it reads anything", async () => {
    const actor = { spaceId: "space-1", userId: "user-b" } as Actor;
    // Deps that throw on any use show the refusal comes first.
    const deps = new Proxy(
      {},
      {
        get() {
          throw new Error("read deps");
        },
      },
    ) as never;
    const refused = sendAsUser(deps, actor, {
      botId: "bot-1",
      text: "Mornings only",
      expectedUserId: "user-a",
    });
    await expect(refused).rejects.toBeInstanceOf(ClientError);
    await expect(refused).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });
});
