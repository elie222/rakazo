import { writeText } from "@exact/clipboard";
import { AI_CONSENT_REQUIRED, PageAskEventSchema } from "@rakazo/contracts";
import {
  pageAskAnswer,
  pageAskRequest,
  pageCopyRequest,
  pageCopyResult,
  pageLinkRequest,
  pageReplyText,
} from "@rakazo/core/page-viewer";
import type { Result, Sources } from "../../app.contract.d.ts";
import { reply, rpc, rpcStream } from "../api/client.ts";
import { threadTarget } from "../thread/thread-store.ts";

export const NO_ACTION: Result<"heardPage">["action"] = {
  kind: "",
  text: "",
  id: "",
  decline: "",
  nonce: "",
  frame: "",
};

export function readPageAction(message: unknown, frame: string): Result<"heardPage">["action"] {
  if (!frame) return NO_ACTION;
  const ask = pageAskRequest(message);
  if (ask) {
    return {
      ...NO_ACTION,
      ...ask,
      kind: "ask",
      frame,
      nonce: crypto.randomUUID(),
      decline: JSON.stringify(pageAskAnswer(ask.id, null)),
    };
  }
  const copy = pageCopyRequest(message);
  if (copy) {
    return {
      ...NO_ACTION,
      ...copy,
      kind: "copy",
      frame,
      decline: JSON.stringify(pageCopyResult(copy.id, false)),
    };
  }
  const url = pageLinkRequest(message);
  if (url) return { ...NO_ACTION, kind: "link", text: url, frame };
  if (
    message &&
    typeof message === "object" &&
    "type" in message &&
    message.type === "rakazo-page:reply"
  ) {
    const text = pageReplyText("text" in message ? message.text : null);
    if (text) return { ...NO_ACTION, kind: "reply", text, frame };
  }
  return NO_ACTION;
}

const ASK_USES = ["model", "memory"] as const;

export const pageActionSources: Pick<Sources, "copyPageText" | "answerPageQuestion"> = {
  copyPageText: async ([id, text, frame]) => {
    const { error } = await reply(() => writeText(text));
    return { frame, wire: JSON.stringify(pageCopyResult(id, !error)), error };
  },

  answerPageQuestion: async ([pageId, space, kind, chatId, id, text, frame, nonce], store) => {
    const refused = (error: string, sharing = false) => ({
      done: true,
      sharing,
      error,
      frame,
      wire: JSON.stringify(pageAskAnswer(id, null)),
    });
    if (!id || !chatId) return { ...refused(""), done: false };
    const scope = { space: space || null };
    let consent: Awaited<ReturnType<typeof rpc<"aiConsent/status">>> | undefined;
    const check = await reply(async () => {
      consent = await rpc(
        store,
        "aiConsent/status",
        { ...threadTarget(kind, chatId), uses: [...ASK_USES] },
        scope,
      );
    });
    if (check.error) return refused(check.error);
    if (consent?.recipients.some((item) => !item.allowed))
      return refused(AI_CONSENT_REQUIRED, true);

    let result: Result<"answerPageQuestion"> = { ...refused(""), done: false };
    const outcome = await reply(async () => {
      result = await rpcStream(
        store,
        "pages/ask",
        { pageId, text, clientNonce: nonce },
        {
          onEvent: (event) => {
            const parsed = PageAskEventSchema.safeParse(event);
            if (!parsed.success) return;
            const answer = parsed.data;
            if (answer.kind === "failed") result = refused(answer.message);
            else if (answer.kind === "answer") {
              result = { ...refused(""), wire: JSON.stringify(pageAskAnswer(id, answer.text)) };
            }
          },
          onEnd: ({ message }) => {
            if (!result.done) result = refused(message || "The bot couldn’t answer.");
          },
          value: () => result,
        },
        scope,
      );
    });
    return outcome.error ? refused(outcome.error) : result;
  },
};
