import { enabledWorkspaceApps } from "@rakazo/contracts/labs";
import type { Sources } from "../../app.contract.d.ts";
import { rpc, serverBase } from "../api/client.ts";
import { LAB_COPY } from "../settings/general.ts";

export const workspaceSources: Pick<Sources, "workspaceApps" | "workspaceRows"> = {
  workspaceApps: async ([_spaceId], store) => {
    const me = await rpc(store, "me", {}, { space: null });
    return enabledWorkspaceApps(me.labs, { showCollections: true }).map(({ id, webPath }) => ({
      id,
      label: id === "collections" ? "Lists" : LAB_COPY[id].title,
      url: serverBase(store) + webPath,
    }));
  },

  workspaceRows: async ([space, selected], store) => {
    if (!space) return [];
    if (selected === "collections") {
      const lists = await rpc(store, "collections/list", {}, { space });
      return lists
        .filter((list) => list.kind !== "calendar")
        .map((list) => ({
          id: list.id,
          title: list.name,
          detail: list.fields.map((field) => field.name).join(" · "),
        }));
    }
    return [];
  },
};
