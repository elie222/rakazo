import type { DesktopSetup } from "@rakazo/contracts";
import type { Session } from "electron";
import type { LocalSignup } from "../this-computer/local-signup.js";
import { applyLocalSignup } from "../this-computer/local-signup.js";
import { serverHeadersFor } from "./setup-config.js";

// Legacy installations may have several origins in Electron's default session.
// Electron only retains one listener per session.
type Owner = { setup: DesktopSetup; signup: LocalSignup };
const owners = new WeakMap<Session, Map<number, Owner>>();
export function installServerHeaders(
  value: Session,
  setup: DesktopSetup | null,
  appContentsId: number,
  signup?: LocalSignup,
) {
  if (!setup || (!signup && !Object.keys(setup.headers ?? {}).length)) return;
  const windows = owners.get(value) ?? new Map<number, Owner>();
  owners.set(value, windows);
  windows.set(appContentsId, { setup, signup });
  refreshHeaders(value, windows);
  return () => {
    windows.delete(appContentsId);
    refreshHeaders(value, windows);
  };
}

function refreshHeaders(value: Session, windows: Map<number, Owner>) {
  if (windows.size === 0) {
    value.webRequest.onBeforeSendHeaders(null);
    return;
  }
  const active = [...windows.values()];
  const configs = active.map((owner) => owner.setup);
  const names = new Set(
    configs.flatMap((config) =>
      Object.keys(config.headers ?? {}).map((name) => name.toLowerCase()),
    ),
  );
  value.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    const owner = windows.get(details.webContentsId ?? -1);
    const nativeRequest =
      (details.webContentsId === -1 || details.webContentsId === undefined) && !details.frame;
    // Redirects can inherit custom headers. Keep native headers only for their own origin.
    const allowed = nativeRequest
      ? configs.flatMap((config) =>
          Object.keys(serverHeadersFor(details.url, config)).map((name) => name.toLowerCase()),
        )
      : [];
    for (const name of Object.keys(requestHeaders)) {
      const key = name.toLowerCase();
      if (names.has(key) && !allowed.includes(key)) delete requestHeaders[name];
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
