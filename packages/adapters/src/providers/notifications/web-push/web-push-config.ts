import type { WebPushConfig } from "./web-push.js";

/** Loads the sender only for a deployment that turned it on and has the https address it needs. */
export async function createWebPushProvider(config: WebPushConfig | undefined) {
  if (!config || URL.parse(config.webOrigin)?.protocol !== "https:") return undefined;
  const { WebPushProvider } = await import("./web-push.js");
  return new WebPushProvider(config);
}
