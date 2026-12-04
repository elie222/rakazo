import type { Sources, Store } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";

type PendingCalendarSignIn = {
  state: string;
  server: string;
  space: string;
  botId: string;
};

function keptSignIn(store: Store): PendingCalendarSignIn | null {
  try {
    const kept = JSON.parse(store.get(KEPT.calendarSignIn) ?? "null");
    return typeof kept?.state === "string" &&
      typeof kept?.server === "string" &&
      typeof kept?.space === "string" &&
      typeof kept?.botId === "string"
      ? kept
      : null;
  } catch {
    return null;
  }
}

export const calendarSignInSources: Pick<
  Sources,
  "beginCalendarSignIn" | "finishCalendarSignIn" | "disconnectCalendar"
> = {
  beginCalendarSignIn: async ([botId, space, native], store) => {
    let url = "";
    const { error } = await reply(async () => {
      const server = serverBase(store);
      const token = store.get(KEPT.token);
      const started = await rpc(
        store,
        "meetingCalendar/begin",
        { botId, client: native ? "exact" : "web" },
        { base: server, space, token },
      );
      if (store.get(KEPT.token) !== token || serverBase(store) !== server) return;
      const destination = new URL(started.authorizationUrl);
      if (destination.protocol !== "https:")
        throw new Refusal("Calendar sign-in needs a secure browser address.");
      if (native) {
        store.set(
          KEPT.calendarSignIn,
          JSON.stringify({ state: started.state, server, space, botId }),
        );
      }
      url = destination.href;
    });
    return { url, error };
  },

  finishCalendarSignIn: async ([location], store) => {
    let botId = "";
    let space = "";
    const { error } = await reply(async () => {
      const pending = keptSignIn(store);
      const params = new URL(location, "app:/").searchParams;
      const state = params.get("state");
      if (
        !pending ||
        pending.server !== serverBase(store) ||
        !state ||
        state !== pending.state ||
        ["state", "code", "error"].some((key) => params.getAll(key).length > 1)
      ) {
        throw new Refusal("Start calendar sign-in again in Rakazo.");
      }
      store.forget(KEPT.calendarSignIn);
      if (params.get("error") === "denied") {
        ({ botId, space } = pending);
        return;
      }
      if (params.get("error") === "unavailable")
        throw new Refusal("Calendar sign-in is temporarily unavailable.");
      const code = params.get("code");
      if (!code || params.has("error")) throw new Refusal("Calendar sign-in did not complete.");
      const token = store.get(KEPT.token);
      await rpc(
        store,
        "meetingCalendar/complete",
        { state, code },
        { base: pending.server, token, space: pending.space, timeout: 40_000 },
      );
      if (store.get(KEPT.token) === token && serverBase(store) === pending.server) {
        botId = pending.botId;
        space = pending.space;
      }
    });
    return { botId, space, error };
  },

  disconnectCalendar: ([space], store) =>
    reply(async () => {
      await rpc(store, "meetingCalendar/disconnect", {}, { space, timeout: 65_000 });
    }),
};
