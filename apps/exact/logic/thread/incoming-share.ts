import { messageTextFits } from "@rakazo/contracts";
import { retry } from "@rakazo/core/retry";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Sources } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply } from "../api/client.ts";
import { ATTACHMENT_READ_MAX_BYTES, attachmentUploadLimit } from "./attachments.ts";
import {
  addShareToDraft,
  beginShareCapture,
  discardIncomingShare,
  incomingShare,
  saveIncomingShare,
} from "./drafts.ts";
import {
  isNativeShareId,
  keepSharedAttachments,
  releaseSharedAttachments,
} from "./shared-attachments.ts";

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
  incomingShare: async (_args, _store, storage) => {
    const { id, text, files, incomplete } = await incomingShare(storage);
    return { id, text, files: files.map(({ path, name }) => ({ id: path, name })), incomplete };
  },

  captureShare: ([title, sharedText, rawUrl, nativeId, attachments, dropped], store, storage) =>
    reply(async () => {
      const id = isNativeShareId(nativeId) ? nativeId : "";
      const { alreadyCaptured, stillCurrent } = await beginShareCapture(storage, id);
      let noContent = "";
      if (!alreadyCaptured) {
        const url = webLink(rawUrl);
        const body = sharedText.trim();
        const combined =
          body || url ? [...new Set([body || title.trim(), url].filter(Boolean))].join("\n\n") : "";
        const text = messageTextFits(combined) ? combined : "";
        const queuedId = id || crypto.randomUUID();
        const files = await keepSharedAttachments(
          storage,
          queuedId,
          attachments,
          // A share can arrive before the server profile. The send checks its limit again.
          attachmentUploadLimit(store, ATTACHMENT_READ_MAX_BYTES),
        );
        const incomplete = dropped > 0 || files.length < attachments.length || text !== combined;
        const share = text || files.length ? { id: queuedId, text, files, incomplete } : null;
        let keepFiles = false;
        try {
          keepFiles = await saveIncomingShare(storage, share, id, stillCurrent);
        } finally {
          if (!keepFiles)
            await releaseSharedAttachments(
              storage,
              files.map(({ path }) => path),
            );
        }
        if (!keepFiles) {
          noContent = "The share was cleared when you signed out.";
        } else if (!share) {
          noContent = combined
            ? "This share exceeds the message limit."
            : incomplete
              ? "None of the shared attachments could be added."
              : "No text or link was shared.";
        }
      }
      if (id) {
        await bestEffort(
          "acknowledge Exact share",
          retry(() => acknowledgeShare(id), {
            attempts: 3,
            retryable: (error) => (error as { status?: number } | null)?.status === 502,
          }),
        );
      }
      if (noContent) throw new Refusal(noContent);
    }),

  placeShare: ([kind, id, shareId], store, storage) =>
    reply(async () => {
      const token = store.get(KEPT.token);
      if (!token) throw new Refusal("Sign in again before sharing.");
      await addShareToDraft(storage, kind, id, shareId, () => store.get(KEPT.token) === token);
    }),

  discardShare: ([id], _store, storage) => reply(() => discardIncomingShare(storage, id)),
};
