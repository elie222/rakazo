import { callIsRinging } from "@rakazo/core/call-client";
import * as z from "zod";
import type { Sources } from "../../app.contract.d.ts";
import { KEPT, reply, rpc } from "../api/client.ts";

const CallAddress = z.object({
  spaceId: z.string().min(1),
  expiresAt: z.string(),
});

export const systemCallSources: Pick<Sources, "registerSystemCallPush" | "systemCallAddress"> = {
  registerSystemCallPush: ([deviceId, appId, token], store) =>
    reply(async () => {
      if (!store.get(KEPT.token)) return;
      await rpc(
        store,
        "notifications/registerCallPush",
        { deviceId, platform: "ios", voipAppId: appId, voipToken: token },
        { space: null },
      );
    }),
  systemCallAddress: ([id, botId, data]) => {
    const empty = { id, botId: "", space: "", expiresAt: "" };
    try {
      const address = CallAddress.safeParse(JSON.parse(data));
      if (!address.success || !botId || !callIsRinging(address.data)) return empty;
      return { id, botId, space: address.data.spaceId, expiresAt: address.data.expiresAt };
    } catch {
      return empty;
    }
  },
};
