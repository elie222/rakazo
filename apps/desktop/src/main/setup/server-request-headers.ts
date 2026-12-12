import type { DesktopSetup } from "@rakazo/contracts";
import type { Session } from "electron";
import type { LocalSignup } from "../this-computer/local-signup.js";
import { applyLocalSignup } from "../this-computer/local-signup.js";
import { serverHeadersFor } from "./setup-config.js";

// Legacy installations may have several origins in Electron's default session.
// Electron only retains one listener per session.
type Owner = { setup: DesktopSetup; signup: LocalSignup; names: Set<string> };
const owners = new WeakMap<Session, Map<number, Owner>>();
export function installServerHeaders(
  value: Session,
  setup: DesktopSetup | null,
  appContentsId: number,
  signup?: LocalSignup,
) {
  if (!setup) return;
  const names = new Set(Object.keys(setup.headers ?? {}).map((name) => name.toLowerCase()));
  const windows = owners.get(value) ?? new Map<number, Owner>();
  owners.set(value, windows);
  windows.set(appContentsId, { setup, signup, names });
  if (signup || names.size) refreshHeaders(value, windows);
  return () => {
    windows.delete(appContentsId);
    if (signup || names.size) refreshHeaders(value, windows);
  };
}

function refreshHeaders(value: Session, windows: Map<number, Owner>) {
  const active = [...windows.values()].filter(({ signup, names }) => signup || names.size);
  if (active.length === 0) {
    value.webRequest.onBeforeSendHeaders(null);
    return;
  }
  const configs = active.map((owner) => owner.setup);
  const allNames = new Set(active.flatMap(({ names }) => [...names]));
  value.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    const owner = windows.get(details.webContentsId ?? -1);
    const nativeRequest =
      (details.webContentsId === -1 || details.webContentsId === undefined) && !details.frame;
    // Two servers can use the same proxy header name. A redirected native
    // request may retain only a value configured for this exact destination.
    const allowed = nativeRequest
      ? configs.flatMap((config) => Object.entries(serverHeadersFor(details.url, config)))
      : [];
    // Redirects keep their originating window. Only its overrides can be
    // inherited, so another window's overrides cannot erase browser defaults.
    const names = owner?.names ?? allNames;
    for (const [name, value] of Object.entries(requestHeaders)) {
      const key = name.toLowerCase();
      if (!names.has(key)) continue;
      if (!allowed.some(([header, saved]) => header.toLowerCase() === key && saved === value))
        delete requestHeaders[name];
    }
    const initiator = details.frame?.url;
    const trustedInitiator = !initiator || !/^(devtools|chrome-extension):/i.test(initiator);
    // The packaged renderer forwards app POSTs through Session.fetch, which keeps
    // the app Origin set by forwardedRendererRequestInit but loses the frame.
    const origin = requestHeaders.Origin ?? requestHeaders.origin;
    const signup =
      nativeRequest && details.method === "POST" && origin
        ? active.find((entry) => entry.signup?.origin === origin)?.signup
        : initiator && URL.parse(initiator)?.origin === owner?.signup?.origin
          ? owner?.signup
          : undefined;
    applyLocalSignup(requestHeaders, details.url, signup);
    callback({
      requestHeaders: {
        ...requestHeaders,
        ...(owner && trustedInitiator ? serverHeadersFor(details.url, owner.setup) : {}),
      },
    });
  });
}
