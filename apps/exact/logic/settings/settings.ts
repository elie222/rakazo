import type { Result, Sources } from "../../app.contract.d.ts";
import { auth, Refusal, reply, rpc, serverBase } from "../api/client.ts";
import { readProfile } from "../auth/session.ts";
import { initial } from "../common/initial.ts";

type Space = Result<"spaceSettings">;

const NAME_MAX = 80;

const NO_SPACE: Space = { name: "", canRename: false, members: [] };

export const settingsSources: Pick<
  Sources,
  "account" | "renameAccount" | "spaceSettings" | "renameSpace" | "server"
> = {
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

  spaceSettings: async ([spaceId], store) => {
    if (!spaceId) return NO_SPACE;
    const [navigation, members] = await Promise.all([
      rpc(store, "spaces/list", {}),
      rpc(store, "spaces/members/list", { spaceId }),
    ]);
    const space = navigation.spaces.find((candidate) => candidate.id === spaceId);
    return {
      name: space?.name ?? members.spaceName,
      canRename: space?.canRename === true,
      members: members.members.map((member) => ({
        id: member.userId,
        name: member.name || member.email,
        email: member.email,
        initial: initial(member.name || member.email),
        owner: member.role === "owner",
      })),
    };
  },

  renameSpace: ([spaceId, name], store) =>
    reply(async () => {
      await rpc(store, "spaces/rename", { spaceId, name: name.trim() });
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
