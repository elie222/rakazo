import type { Sources } from "../../app.contract.d.ts";
import { KEPT, reply, serverBase } from "../api/client.ts";
import { keptProfile } from "../auth/session.ts";

export const menuSources: Pick<Sources, "menuChat" | "menuPreferences" | "configureMenu"> = {
  menuChat: ([main, focused, spaceId], store, _storage, native) => {
    if (!main || !native?.available) return { ticket: "", bot: "" };
    native.watch("menu-chat");
    const token = store.get(KEPT.token);
    const userId = keptProfile(store).userId;
    const scope =
      token && userId && spaceId ? { origin: serverBase(store), token, userId, spaceId } : null;
    const state = native.call({ op: "menu-sync", focused, scope });
    return {
      ticket: typeof state.ticket === "string" ? state.ticket : "",
      bot: typeof state.bot === "string" ? state.bot : "",
    };
  },
  menuPreferences: (_args, _store, _storage, native) => {
    native?.watch("menu-chat");
    const state = native?.available ? native.call({ op: "menu-preferences" }) : {};
    return {
      available: state.available === true,
      enabled: state.enabled === true,
      previews: state.previews === true,
      failed: state.failed === true,
    };
  },
  configureMenu: ([enabled, previews], _store, _storage, native) =>
    reply(async () => {
      if (native?.available) await native.later({ op: "menu-configure", enabled, previews });
    }),
};
