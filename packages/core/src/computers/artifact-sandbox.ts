import type { MessageBlock, PageSectionAnchor, PageState } from "@rakazo/contracts";
import {
  PAGE_ASK_MAX_LENGTH,
  PAGE_LIVE_RESULT_MAX_BYTES,
  PAGE_ROUTINE_KEY,
  PAGE_SOURCE_ERRORS,
  PAGE_SOURCE_ID_MAX_LENGTH,
  PAGE_STATE_MAX_BYTES,
  PAGE_STATE_MAX_KEYS,
  PageSection,
  PageSectionOccurrence,
  PageStateSchema,
  pageStateBytes,
} from "@rakazo/contracts";

// Same policy as the web preview: nothing loads from the network, so a script
// cannot send what it reads to a remote image or font URL.
export const SANDBOXED_ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'";

const PLAIN_HTML_DOCTYPE = /^\s*<!doctype\s+html\s*>/i;

/**
 * The CSP is a second layer, not the isolation boundary: on web that is the iframe's
 * `sandbox="allow-scripts"` (no `allow-same-origin`); on native it is the WebView never
 * sharing the app's cookies/storage and being blocked from navigating. Within that
 * boundary the CSP still blocks outbound network requests a script might attempt.
 */
export function withSandboxedArtifactCsp(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${SANDBOXED_ARTIFACT_CSP}">`;
  const leadingDoctype = html.match(PLAIN_HTML_DOCTYPE);
  if (!leadingDoctype) return `<!DOCTYPE html>${meta}${html}`;
  const end = leadingDoctype[0].length;
  return `${html.slice(0, end)}${meta}${html.slice(end)}`;
}

const HEX_COLOR = /^#[0-9a-f]{3,8}$/i;

/** Served by the API; the viewer inlines it, since the sandbox policy loads nothing. */
export const PAGE_RUNTIME_PATH = "/api/v1/assets/page-runtime.js";
export const CHART_RUNTIME_PATH = "/api/v1/assets/chart-runtime.js";

/** Libraries a page can import. */
export const PAGE_LIBRARIES = ["d3", "three"] as const;
export type PageLibrary = (typeof PAGE_LIBRARIES)[number];

const LIBRARIES_HEADER = "/*page-libraries:";

export const pageLibraryPath = (name: PageLibrary) => `/api/v1/assets/page-library-${name}.js`;

/** Opens a page's compiled code with the libraries it imports, for `pageScriptPaths` to read. */
export function pageLibrariesHeader(libraries: readonly PageLibrary[]): string {
  return libraries.length ? `${LIBRARIES_HEADER}${libraries.join()}*/` : "";
}

/** The scripts a page's compiled code runs on: the libraries it imports, then the runtime. */
export function pageScriptPaths(code: string): string[] {
  const named = code.startsWith(LIBRARIES_HEADER)
    ? code.slice(LIBRARIES_HEADER.length, code.indexOf("*/")).split(",")
    : [];
  return [
    ...PAGE_LIBRARIES.filter((name) => named.includes(name)).map(pageLibraryPath),
    PAGE_RUNTIME_PATH,
  ];
}

/** Those scripts as the one text `pageViewerDocument` inlines. */
export async function loadPageScripts(
  code: string,
  load: (path: string) => Promise<string>,
): Promise<string> {
  return (await Promise.all(pageScriptPaths(code).map(load))).join("\n");
}

export function chartViewerDocument(
  runtime: string,
  { spec, data }: Extract<MessageBlock, { kind: "chart" }>,
  theme: "light" | "dark",
): string {
  const boot = JSON.stringify({ spec, data }).replace(/</g, "\\u003c");
  return withSandboxedArtifactCsp(
    [
      `<!DOCTYPE html><html lang="en" style="color-scheme:${theme}"><meta charset="utf-8">`,
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<style>
        body{box-sizing:border-box;height:100dvh;margin:0;padding:12px 16px;color:CanvasText;background:transparent;font:14px system-ui}
        main{height:100%;display:flex;flex-direction:column}
        #plot{flex:1;min-height:180px}
        [hidden]{display:none}
        h1{font-size:16px;margin:0 0 6px;font-weight:600;overflow-wrap:anywhere}
        ul{display:flex;flex-wrap:wrap;gap:4px 12px;margin:0 0 6px;padding:0;list-style:none;font-size:12px}
        li{display:inline-flex;align-items:center;gap:6px;overflow-wrap:anywhere}
        li span{flex:none;width:0.75em;height:0.75em;border-radius:25%}
        svg{display:block;max-width:100%;height:auto}
        [role=alert]{font-size:14px}
      </style>`,
      '<main><h1 hidden></h1><ul hidden></ul><div id="plot"></div></main>',
      `<script id="chart-data" type="application/json">${boot}</script>`,
      `<script>${runtime.replace(/<\/script/gi, "<\\/script")}</script>`,
    ].join(""),
  );
}

export const PAGE_PREVIEW_SCROLL_MESSAGE = "rakazo-page:scroll-preview";
export function pagePreviewScrollGuard(requireFinePointer: boolean): string {
  const scrollbarRules = `
  :root { overflow-anchor: none; scrollbar-width: none; }
  :root::-webkit-scrollbar { display: none; }
`;
  const stylesheet = requireFinePointer
    ? `@media (pointer: fine) {${scrollbarRules}}`
    : scrollbarRules;
  return `<style>${stylesheet}</style><script>
(() => {
  const shell = parent;
  ${requireFinePointer ? 'const finePointer = matchMedia("(pointer: fine)");' : ""}
  const scroll = window.scrollTo.bind(window);
  addEventListener("message", (event) => {
    const data = event.data;
    if (${requireFinePointer ? "finePointer.matches && " : ""}event.source === shell && data?.type === "${PAGE_PREVIEW_SCROLL_MESSAGE}" && Number.isFinite(data.top) && data.top >= 0) {
      scroll({ top: data.top, behavior: "instant" });
    }
  });
})();
</script>`;
}

/**
 * A page as one self-contained document for the same sandboxed viewers: the runtime
 * and a boot script carrying the page's compiled code. `<` is escaped in the JSON so no page
 * text can close the script element.
 */
export function pageViewerDocument(input: {
  runtime: string;
  /** The page compiled for the viewer, as the API returns it. */
  code: string;
  theme: "light" | "dark";
  errorTitle: string;
  /** The host surface the page sits on, as a hex colour; it paints behind the page on screen. */
  surface?: string;
  /** A scrollable, read-only preview follows the surrounding card’s scroll position. */
  scrollPreview?: boolean;
  /** A touch tablet or phone, where pages sit closer to the edge. */
  touch?: boolean;
  /** The host can put a page's reply in a chat composer beside it; public pages have none. */
  reply?: boolean;
  /** The host can send the page's questions into its chat and answer them. */
  ask?: boolean;
  runRoutine?: boolean;
  /** The host replies with JSON strings and asks the reader to confirm page actions. */
  confirmActions?: boolean;
  /** The host reads live sources for the viewer; without it a page shows its snapshots. */
  live?: boolean;
  /** The host reads and changes the page's lists; without it a page says to open it in Rakazo. */
  lists?: boolean;
  review?: boolean;
  commentLabel?: string;
  reviewAnchor?: string;
  reviewAnchorOccurrence?: number;
  topInset?: number;
  /** Pixels the host covers at the bottom (a docked composer); bottom bars and the end clear it. */
  bottomInset?: number;
  /** The reader's app language, for the kit's own words when the page does not set `lang`. */
  lang?: string;
  state?: PageState;
  images?: Record<string, string>;
}): string {
  const boot = JSON.stringify({
    code: input.code,
    images: input.images,
    theme: input.theme,
    errorTitle: input.errorTitle,
    lang: input.lang,
    review: input.review || undefined,
    commentLabel: input.commentLabel,
    reviewAnchor: input.review ? input.reviewAnchor : undefined,
    reviewAnchorOccurrence: input.review ? input.reviewAnchorOccurrence : undefined,
    state: input.state,
  }).replace(/</g, "\\u003c");
  const inset = (edge: "top" | "bottom", pixels = 0) =>
    Number.isFinite(pixels) && pixels > 0 ? `--rk-${edge}-inset:${Math.round(pixels)}px;` : "";
  const insets = inset("top", input.topInset) + inset("bottom", input.bottomInset);
  return [
    `<!DOCTYPE html><html${input.touch ? " data-touch" : ""}${input.reply ? " data-reply" : ""}${input.ask ? " data-ask" : ""}${input.runRoutine ? " data-run-routine" : ""}${input.confirmActions ? " data-confirm-actions" : ""}${input.live ? " data-live" : ""}${input.lists ? " data-lists" : ""}><head><meta charset="utf-8">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    input.scrollPreview ? pagePreviewScrollGuard(false) : "",
    `<script>${input.runtime}</script>`,
    input.surface !== undefined && HEX_COLOR.test(input.surface)
      ? `<style>@media screen{:root[data-theme]{--background:${input.surface}}}</style>`
      : "",
    insets ? `<style>@media screen{:root{${insets}}}</style>` : "",
    "</head>",
    `<body><div id="root"></div><script>RakazoPage.mount(${boot})</script></body></html>`,
  ].join("");
}

/** A page reply's text on one line, as the chat's composer takes it; null when unusable. */
export function pageReplyText(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const clean = text.replace(/\s+/g, " ").trim();
  return clean && clean.length <= 300 ? clean : null;
}

export function pageRoutineActionRequest(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const { type, id } = data as { type?: unknown; id?: unknown };
  return type === "rakazo-page:run-routine" && typeof id === "string" && PAGE_ROUTINE_KEY.test(id)
    ? id
    : null;
}

/** A question a page asked its bot through `askBot`; null when it is not one the host sends. */
export function pageAskRequest(data: unknown): { id: string; text: string } | null {
  if (!data || typeof data !== "object") return null;
  const { type, id, text } = data as { type?: unknown; id?: unknown; text?: unknown };
  if (type !== "rakazo-page:ask" || typeof id !== "string" || typeof text !== "string") return null;
  const question = text.trim();
  if (id.length === 0 || id.length > 64 || !question || question.length > PAGE_ASK_MAX_LENGTH)
    return null;
  return { id, text: question };
}

/** The answer `askBot` waits for: the bot's reply, or null when there is none to give. */
export function pageAskAnswer(id: string, text: string | null) {
  return text === null
    ? { type: "rakazo-page:answer", id, ok: false }
    : { type: "rakazo-page:answer", id, ok: true, text };
}

/**
 * A page's request for a live reading of one of its sources. Only the source id is kept: the tool
 * and its arguments are in the stored page, and the page can never supply them.
 */
export function pageSourceRequest(data: unknown): { id: string } | null {
  if (!data || typeof data !== "object") return null;
  const { type, id } = data as { type?: unknown; id?: unknown };
  if (type !== "rakazo-page:source-fetch" || typeof id !== "string") return null;
  return id.length > 0 && id.length <= PAGE_SOURCE_ID_MAX_LENGTH ? { id } : null;
}

/**
 * What a page receives for a source: the value and its time, or one error code. Built field by
 * field from the host's own result, so nothing else the host holds reaches the page.
 */
export function pageSourceAnswer(
  id: string,
  result: { value?: unknown; asOf?: unknown; error?: unknown } | null,
) {
  const message = { type: "rakazo-page:source", id };
  if (!result || "error" in result || !("value" in result)) {
    const error = PAGE_SOURCE_ERRORS.find((known) => known === result?.error) ?? "failed";
    return { ...message, ok: false as const, error };
  }
  let size: number;
  try {
    size = new TextEncoder().encode(JSON.stringify(result.value) ?? "").length;
  } catch {
    return { ...message, ok: false as const, error: "failed" as const };
  }
  if (size > PAGE_LIVE_RESULT_MAX_BYTES) {
    return { ...message, ok: false as const, error: "too_large" as const };
  }
  const asOf =
    typeof result.asOf === "string" && ISO_INSTANT.test(result.asOf) ? result.asOf : undefined;
  return asOf === undefined
    ? { ...message, ok: true as const, value: result.value }
    : { ...message, ok: true as const, value: result.value, asOf };
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** A page's copy buttons send at most this much; the kit refuses longer text before asking. */
export const PAGE_COPY_MAX_LENGTH = 20_000;

/**
 * Text a page asked the app to put on the clipboard, which the sandbox cannot reach on every
 * browser or WebView. The app only ever writes it: no page message reads the clipboard back.
 */
export function pageCopyRequest(data: unknown): { id: string; text: string } | null {
  if (!data || typeof data !== "object") return null;
  const { type, id, text } = data as { type?: unknown; id?: unknown; text?: unknown };
  if (type !== "rakazo-page:copy" || typeof id !== "string" || typeof text !== "string")
    return null;
  if (id.length === 0 || id.length > 64 || text.length === 0) return null;
  return text.length <= PAGE_COPY_MAX_LENGTH ? { id, text } : null;
}

/** A web or mail link a page asked the app to open; anything else stays inside the page. */
export function pageLinkRequest(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const { type, url } = data as { type?: unknown; url?: unknown };
  if (type !== "rakazo-page:open-link" || typeof url !== "string" || url.length > 4096) return null;
  try {
    const parsed = new URL(url);
    return ["http:", "https:", "mailto:"].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

const PAGE_STATE_MESSAGE = "rakazo-page:state";

export function pageStateRequest(data: unknown): PageState | null {
  if (!data || typeof data !== "object") return null;
  const { type, values } = data as { type?: unknown; values?: unknown };
  if (type !== PAGE_STATE_MESSAGE || !values || typeof values !== "object") return null;
  const entries = Object.entries(values);
  if (entries.length > PAGE_STATE_MAX_KEYS) return null;
  const valid = entries.filter(
    ([key, value]) => PageStateSchema.safeParse(Object.fromEntries([[key, value]])).success,
  );
  const kept = Object.fromEntries(valid);
  // More than one save can hold is refused by the server anyway, so it is not sent.
  return valid.length > 0 && pageStateBytes(kept) <= PAGE_STATE_MAX_BYTES ? kept : null;
}

/** The answer a page's copy button waits for. */
export function pageCopyResult(id: string, ok: boolean) {
  return { type: "rakazo-page:copied", id, ok };
}

/** A frame can suggest a quote. Only the host form can submit a comment. */
export function pageSelectionRequest(message: unknown) {
  if (
    !message ||
    typeof message !== "object" ||
    !("type" in message) ||
    message.type !== "rakazo-page:comment" ||
    !("text" in message) ||
    typeof message.text !== "string" ||
    message.text.length > 1000 ||
    !message.text.trim()
  )
    return;
  const section = PageSection.safeParse("section" in message ? message.section : undefined);
  const occurrence = PageSectionOccurrence.optional().safeParse(
    "sectionOccurrence" in message ? message.sectionOccurrence : undefined,
  );
  if (!section.success || !occurrence.success) return;
  return {
    anchor: { section: section.data, sectionOccurrence: occurrence.data },
    text: message.text.trim(),
  };
}

/** Untrusted labels from the shown frame, used only as choices in the host's comment form. */
export function pageReviewSections(message: unknown): PageSectionAnchor[] | undefined {
  if (
    !message ||
    typeof message !== "object" ||
    !("type" in message) ||
    message.type !== "rakazo-page:sections" ||
    !("sections" in message) ||
    !Array.isArray(message.sections)
  )
    return undefined;
  const cleanSection = (label: unknown) =>
    typeof label === "string" ? label.slice(0, 200).replace(/\s+/g, " ").trim() : "";
  if ("anchors" in message && Array.isArray(message.anchors)) {
    const seen = new Set<string>();
    return message.anchors.slice(0, 80).flatMap((anchor: unknown) => {
      if (!anchor || typeof anchor !== "object" || !("section" in anchor)) return [];
      const section = cleanSection(anchor.section);
      const occurrence = PageSectionOccurrence.safeParse(
        "sectionOccurrence" in anchor ? anchor.sectionOccurrence : undefined,
      );
      if (!section || !occurrence.success) return [];
      const key = JSON.stringify([section, occurrence.data]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ section, sectionOccurrence: occurrence.data }];
    });
  }
  const labels = message.sections.slice(0, 80).flatMap((label: unknown) => {
    const text = cleanSection(label);
    return text ? [text] : [];
  });
  return [...new Set(labels)].map((section) => ({ section }));
}
