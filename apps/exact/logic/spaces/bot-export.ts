import { RAKAZO_BOTS_EXPORT_MAX } from "@rakazo/core/agent-import";
import { bestEffort } from "@rakazo/logging/best-effort";
import { z } from "zod";
import type { Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc, serverRequest } from "../api/client.ts";
import { accountScope, checkSession } from "../settings/account-identity.ts";

const tokenReply = z.object({ token: z.string().min(1) });
const sizeRefusal = z.object({ tooLarge: z.array(z.string()).min(1) });

export const spaceBotExportSources: Pick<
  Sources,
  "spaceBotExportChoices" | "prepareSpaceBotExport"
> = {
  spaceBotExportChoices: async ([spaceId], store) => {
    const account = accountScope(store);
    const request = { ...account, space: spaceId };
    const [bots, groups] = await Promise.all([
      rpc(store, "bots/list", {}, request),
      bestEffort("load groups for bot export", rpc(store, "groups/list", {}, request)),
    ]);
    checkSession(store, account);
    const botIds = new Set(bots.map(({ id }) => id));
    return {
      spaceId,
      limit: RAKAZO_BOTS_EXPORT_MAX,
      bots: bots.map(({ id, name }) => ({ id, name })),
      groups: (groups ?? [])
        .map(({ id, name, members }) => ({
          id,
          name,
          botIds: members.map(({ botId }) => botId).filter((botId) => botIds.has(botId)),
        }))
        .filter((group) => group.botIds.length > 0),
    };
  },

  prepareSpaceBotExport: async ([spaceId, botIds], store) => {
    let url = "";
    const { error } = await reply(async () => {
      if (!spaceId || botIds.length === 0 || botIds.length > RAKAZO_BOTS_EXPORT_MAX)
        throw new Refusal("Choose bots to export.");
      const account = accountScope(store);
      const request = { ...account, space: spaceId, timeout: 120_000 };
      const response = await serverRequest(
        store,
        "/api/bots/export",
        { method: "POST", body: { botIds } },
        request,
      );
      checkSession(store, account);
      if (response.status === 422) {
        const refused = sizeRefusal.safeParse(await response.json());
        if (refused.success)
          throw new Refusal(`Too large to export: ${refused.data.tooLarge.join(", ")}.`);
      }
      if (!response.ok) throw new Refusal("Could not export these bots. Try again.");
      const { token } = tokenReply.parse(await response.json());
      checkSession(store, account);
      const address = new URL("/api/bots/export", request.base);
      address.searchParams.set("token", token);
      url = address.href;
    });
    return { url, error };
  },
};
