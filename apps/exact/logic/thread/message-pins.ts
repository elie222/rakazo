import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";
import { threadTarget } from "./thread-store.ts";

export const messagePinSources: Pick<Sources, "messagePins" | "setMessagePin"> = {
  messagePins: async ([kind, id], store) => {
    const list = await rpc(store, "threads/pins", threadTarget(kind, id));
    return { loaded: true, items: list.map((pin) => ({ ...pin, image: pin.image === true })) };
  },
  setMessagePin: ([kind, id, messageId, pinned], store) =>
    reply(async () => {
      await rpc(store, "threads/setPin", { ...threadTarget(kind, id), messageId, pinned });
    }),
};
