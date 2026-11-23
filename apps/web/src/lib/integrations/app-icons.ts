/** Bundled marks for well-known apps, keyed by the host of the app's remote server URL. */
const APP_ICONS: Record<string, string> = {
  "gmailmcp.googleapis.com": "/app-icons/gmail.svg",
  "drivemcp.googleapis.com": "/app-icons/googledrive.svg",
  "docsmcp.googleapis.com": "/app-icons/googledocs.svg",
  "sheetsmcp.googleapis.com": "/app-icons/googlesheets.svg",
  "slidesmcp.googleapis.com": "/app-icons/googleslides.svg",
  "calendarmcp.googleapis.com": "/app-icons/googlecalendar.svg",
};

/** The bundled mark for a server's endpoint, or null when the app has none. */
export function appIconForEndpoint(endpoint: string | null | undefined): string | null {
  if (!endpoint || !URL.canParse(endpoint)) return null;
  return APP_ICONS[new URL(endpoint).hostname] ?? null;
}
