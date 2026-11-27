import type { Answer, Overlay, Sources } from "../app.contract.d.ts";
import { botSettingsSources } from "./bots/bot-settings.ts";
import { inboxSources } from "./inbox/inbox.ts";
import { panelSources } from "./panel/panel.ts";
import { sessionSources } from "./session/session.ts";
import { settingsSources } from "./settings/settings.ts";
import { threadOverlay, threadSources } from "./thread/thread.ts";

// A person names their own server at run time, so any HTTPS host is allowed, and plain HTTP only
// to this machine (a local server in development). The kept names are KEPT's, in api/client.ts.
export const grants = [
  "net.fetch https:",
  "net.fetch loopback",
  "secret.keep session.token",
  "secret.keep session.server",
  "secret.keep session.profile",
  "secret.keep session.space",
].join("\n");

const sources: Sources = {
  ...sessionSources,
  ...inboxSources,
  ...threadSources,
  ...panelSources,
  ...settingsSources,
  ...botSettingsSources,
};

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);

export const overlay: Overlay = threadOverlay;
