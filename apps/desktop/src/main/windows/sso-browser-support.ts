import { app } from "electron";
import { DEEP_LINK_SCHEME } from "./deep-link.js";

/** The preload offers `sso` only to app windows started with this argument. */
export const SSO_BROWSER_ARGUMENT = "--rakazo-sso-browser";

/** The browser sign-in returns through a `rakazo://` link, so the OS must hand those to this app. */
export function ssoBrowserSupported() {
  return app.isDefaultProtocolClient(DEEP_LINK_SCHEME);
}
