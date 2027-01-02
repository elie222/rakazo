import { urlLinkParts } from "@rakazo/core/user-markdown";
import { useMemo } from "react";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Finds links before escaping, so the punctuation around a link never becomes part of it.
function textToHtml(text: string): string {
  return urlLinkParts(text)
    .map((part) => {
      const label = escapeHtml(part.value);
      // Web links only: the desktop app opens nothing else from this frame.
      if (part.type !== "link" || !/^https?:/i.test(part.href)) return label;
      return `<a href="${escapeHtml(part.href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    })
    .join("");
}

function buildSrcDoc(text: string, html?: string | null, dark?: boolean): string {
  const body = html ? html : `<div class="plain">${textToHtml(text)}</div>`;
  const scheme = dark === true ? "dark" : dark === false ? "light" : "light dark";
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https: data:;" />
<base target="_blank" rel="noopener noreferrer" />
<style>
  :root { color-scheme: ${scheme}; }
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 14px;
    line-height: 1.55;
    color: CanvasText;
    overflow-wrap: anywhere;
  }
  .plain { white-space: pre-wrap; }
  a { color: LinkText; text-decoration: underline; text-underline-offset: 2px; }
  blockquote {
    margin: 0.75em 0;
    padding-left: 0.85em;
    border-left: 2px solid color-mix(in srgb, currentColor 25%, transparent);
    opacity: 0.78;
  }
  img { max-width: 100%; height: auto; }
</style>
</head>
<body>${body}</body>
</html>`;
}

function estimateFrameHeight(text: string, html?: string | null): number {
  if (html) return 420;
  const lines = text
    .split("\n")
    .reduce((total, line) => total + Math.max(1, Math.ceil(line.length / 84)), 0);
  return Math.min(Math.max(lines * 22 + 16, 48), 520);
}

/**
 * Renders email content inside a sandboxed iframe with no scripts and no same-origin access,
 * keeping untrusted email markup isolated from the workspace app.
 */
export function EmailBodyFrame({
  text,
  html,
  title,
}: {
  text: string;
  html?: string | null;
  title: string;
}) {
  const isDark =
    typeof document !== "undefined"
      ? document.documentElement.classList.contains("dark")
      : undefined;
  const srcDoc = useMemo(() => buildSrcDoc(text, html, isDark), [text, html, isDark]);
  const height = useMemo(() => estimateFrameHeight(text, html), [text, html]);

  return (
    <iframe
      title={title}
      srcDoc={srcDoc}
      sandbox="allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      style={{ height }}
      className="w-full border-0 bg-transparent"
    />
  );
}
