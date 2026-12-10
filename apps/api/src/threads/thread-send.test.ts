import type { Actor } from "@rakazo/contracts";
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
    await expect(
      sendAsUser(deps, actor, { botId: "bot-1", text: "Mornings only", expectedUserId: "user-a" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
