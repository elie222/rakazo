import { bytesToBase64, pageMapAnswer, pageMapRequest } from "@rakazo/core";
import { currentApiBase } from "../api/api";
import { fetchServer } from "../api/server-headers";

/** Answers a page's request for one file of its street map; false when the message is another. */
export function answerPageMap(message: unknown, answer: (message: object) => void): boolean {
  const map = pageMapRequest(message);
  if (!map) return false;
  const apiBase = currentApiBase();
  void fetchServer(new URL(map.path, apiBase).href, {}, apiBase)
    .then(async (response) =>
      response.ok
        ? { body: bytesToBase64(new Uint8Array(await response.arrayBuffer())) }
        : { off: response.status === 404 },
    )
    .catch(() => ({ off: false }))
    .then((result) => answer(pageMapAnswer(map.id, result)));
  return true;
}
