import type { NativeModule, Result, Sources } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply } from "../api/client.ts";

export function localStatus(native?: NativeModule | null): Result<"localHost"> {
  const off = { phase: "", server: "", register: false };
  if (!native?.available) return off;
  try {
    const state = native.call({ op: "status" });
    if (typeof state.phase !== "string" || typeof state.server !== "string") return off;
    return { phase: state.phase, server: state.server, register: state.register === true };
  } catch {
    return off;
  }
}

export const localHostSources: Pick<Sources, "localHost" | "manageHost" | "registerHere"> = {
  localHost: (_, _store, _storage, native) => {
    if (native?.available) native.watch("local-host");
    return localStatus(native);
  },
  manageHost: ([start], store, _storage, native) =>
    reply(async () => {
      if (!native?.available || store.get(KEPT.token)) throw new Refusal("Sign out first.");
      await native.later({ op: start ? "start" : "stop" });
    }),
  registerHere: async ([server, name, email, password], store, _storage, native) => {
    let checkEmail = false;
    const { error } = await reply(async () => {
      const host = localStatus(native);
      if (!native?.available || !host.register || host.server !== server || store.get(KEPT.token))
        throw new Refusal("Check the local server.");
      const address = email.trim();
      const { status } = await native.later({
        op: "signup",
        server,
        name: name.trim() || address.split("@")[0] || "User",
        email: address,
        password,
      });
      if (status !== "registered" && status !== "verify-email")
        throw new Refusal("Couldn’t create an account.");
      checkEmail = status === "verify-email";
    });
    return { error, checkEmail };
  },
};
