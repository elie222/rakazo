import type { DesktopSetup } from "@rakazo/contracts";
import type { Session } from "electron";
import type { LocalSignup } from "../this-computer/local-signup.js";
import { applyLocalSignup } from "../this-computer/local-signup.js";
import { serverHeadersFor } from "./setup-config.js";

// Electron only retains one listener per session.
const AUTH_CAPABILITIES_PATH = "/api/auth/capabilities";
type Owner = { setup: DesktopSetup; signup: LocalSignup; names: Set<string> };
type HeaderState = { windows: Map<number, Owner>; names: Set<string>; installed: boolean };
const sessions = new WeakMap<Session, HeaderState>();
export function installServerHeaders(
  value: Session,
  setup: DesktopSetup | null,
  appContentsId: number,
  signup?: LocalSignup,
) {
  if (!setup) return;
  const names = new Set(Object.keys(setup.headers ?? {}).map((name) => name.toLowerCase()));
  const state = sessions.get(value) ?? {
    windows: new Map<number, Owner>(),
    names: new Set<string>(),
    installed: false,
  };
  sessions.set(value, state);
  state.windows.set(appContentsId, { setup, signup, names });
  // A native redirect may finish after the source closes. Retain only header
  // names for stripping, never the closed window's credential values.
  for (const name of names) state.names.add(name);
  if (!state.installed && (signup || names.size)) {
    installFilter(value, state);
    state.installed = true;
  }
  return () => {
    state.windows.delete(appContentsId);
  };
}

function installFilter(value: Session, { windows, names: allNames }: HeaderState) {
  value.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    const owner = windows.get(details.webContentsId ?? -1);
    const nativeRequest =
      (details.webContentsId === -1 || details.webContentsId === undefined) && !details.frame;
    // Two servers can use the same proxy header name. A redirected native
    // request may retain only a value configured for this exact destination.
    const active = nativeRequest ? [...windows.values()] : [];
    const allowed = active.flatMap(({ setup }) =>
      Object.entries(serverHeadersFor(details.url, setup)),
    );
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
    // The packaged renderer forwards app requests through Session.fetch, which keeps
    // the app Origin set by forwardedRendererRequestInit but loses the frame.
    const origin = requestHeaders.Origin ?? requestHeaders.origin;
    const forwardedLocalSignup =
      nativeRequest &&
      Boolean(origin) &&
      (details.method === "POST" ||
        (details.method === "GET" && URL.parse(details.url)?.pathname === AUTH_CAPABILITIES_PATH));
    const signup = forwardedLocalSignup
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
