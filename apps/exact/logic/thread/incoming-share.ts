import { messageTextFits } from "@rakazo/contracts";
import type { Sources } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply } from "../api/client.ts";
import { addSharedText, incomingText, saveIncomingText } from "./drafts.ts";

function webLink(value: string): string {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return "";
  }
}

export const incomingShareSources: Pick<
  Sources,
  "incomingShare" | "captureShare" | "placeShare" | "discardShare"
> = {
  incomingShare: async (_args, _store, storage) => ({ text: await incomingText(storage) }),

  captureShare: ([title, sharedText, rawUrl], _store, storage) =>
    reply(async () => {
      const url = webLink(rawUrl);
      const text = sharedText.trim();
      const heading = title.trim();
      const parts = [text || heading, url].filter(Boolean);
      const combined = [...new Set(parts)].join("\n\n");
      if (!combined || (!text && !url)) throw new Refusal("No text or link was shared.");
      if (!messageTextFits(combined)) throw new Refusal("This share exceeds the message limit.");
      await saveIncomingText(storage, combined);
    }),

  placeShare: ([kind, id, text], store, storage) =>
    reply(async () => {
      const token = store.get(KEPT.token);
      if (!token) throw new Refusal("Sign in again before sharing.");
      await addSharedText(storage, kind, id, text, () => store.get(KEPT.token) === token);
    }),

  discardShare: (_args, _store, storage) => reply(() => saveIncomingText(storage, "")),
};
