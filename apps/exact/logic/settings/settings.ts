import type { Sources } from "../../app.contract.d.ts";
import { auth, Refusal, reply, rpc, serverBase } from "../api/client.ts";
import { readProfile } from "../auth/session.ts";

const NAME_MAX = 80;

export const settingsSources: Pick<Sources, "account" | "renameAccount" | "server"> = {
  account: async (_args, store) => {
    const { name, email } = await readProfile(store);
    return { name, email };
  },

  renameAccount: ([name], store) =>
    reply(async () => {
      const next = name.trim();
      if (!next || next.length > NAME_MAX) throw new Refusal("Enter a name.");
      await auth(store, "update-user", { method: "POST", body: { name: next } });
    }),

  server: async (_args, store) => {
    const address = serverBase(store);
    try {
      return { address, version: (await rpc(store, "health", {})).version };
    } catch {
      return { address, version: "" };
    }
  },
};
