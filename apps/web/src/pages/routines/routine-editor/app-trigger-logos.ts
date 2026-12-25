import { mcpAppLogo, mcpPresetLogo, POPULAR_TRIGGER_APPS } from "@rakazo/core";

const encodeSvg = (svg: string) => `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;

const SLACK_LOGO = encodeSvg(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<path fill="#E01E5A" d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zm1.271 0a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z"/>' +
    '<path fill="#36C5F0" d="M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zm0 1.271a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z"/>' +
    '<path fill="#2EB67D" d="M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zm-1.268 0a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z"/>' +
    '<path fill="#ECB22E" d="M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zm0-1.268a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"/>' +
    "</svg>",
);

const ERROR_TRACKER_LOGO = encodeSvg(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#362D59" d="M13.91 2.615a2.192 2.192 0 0 0-3.82 0L6.61 8.636l.747.432a12.37 12.37 0 0 1 6.135 9.964h-2.067a10.305 10.305 0 0 0-5.158-8.172l-.746-.432-2.164 3.748a2.192 2.192 0 0 0 1.91 3.296h2.297v1.724H5.267a3.916 3.916 0 0 1-3.394-5.875l8.73-15.12a3.916 3.916 0 0 1 6.794 0l8.73 15.12a3.916 3.916 0 0 1-3.394 5.875h-5.388v-1.724h5.388a2.192 2.192 0 0 0 1.91-3.296l-8.73-15.12Z"/></svg>',
);

const EXTRA_LOGOS: Record<string, string | undefined> = {
  gmail: mcpAppLogo("https://gmailmcp.googleapis.com") ?? undefined,
  github: mcpPresetLogo("https://api.githubcopilot.com/mcp/"),
  linear: mcpPresetLogo("https://mcp.linear.app/mcp"),
  notion: mcpPresetLogo("https://mcp.notion.com/mcp"),
  slack: SLACK_LOGO,
  [POPULAR_TRIGGER_APPS[4].app]: ERROR_TRACKER_LOGO,
};

/** Bundled brand SVG data URL for common trigger apps (loaded only in the lazy RoutineEditor chunk). */
export function triggerAppLogo(app: string): string | undefined {
  return EXTRA_LOGOS[app.toLowerCase()];
}
