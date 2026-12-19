import { bestEffort } from "@rakazo/logging/best-effort";
import type katex from "katex";
import { useEffect, useMemo, useState } from "react";

type Katex = typeof katex;

export const MAX_EQUATION_LENGTH = 4096;

let loaded: Katex | undefined;
let loading = false;
// Failed formulas show source until another formula successfully loads KaTeX.
const waiting = new Set<(renderer: Katex | null) => void>();

function loadMath() {
  if (loading) return;
  loading = true;
  void bestEffort("load chat math renderer", import("katex")).then((module) => {
    loading = false;
    loaded = module?.default;
    for (const notify of waiting) notify(loaded ?? null);
    if (loaded) waiting.clear();
  });
}

function renderMath(renderer: Katex | undefined, tex: string, displayMode: boolean) {
  if (!renderer || !tex || tex.length > MAX_EQUATION_LENGTH) return undefined;
  try {
    return renderer.renderToString(tex, {
      displayMode,
      output: "mathml",
      trust: false,
      maxSize: 20,
      maxExpand: 250,
    });
  } catch (error) {
    if (error instanceof renderer.ParseError || error instanceof RangeError) return undefined;
    throw error;
  }
}

export function MarkdownMath({
  tex,
  source,
  display,
  deferred,
}: {
  deferred: boolean;
  tex: string;
  source: string;
  display: boolean;
}) {
  const [renderer, setRenderer] = useState<Katex | null | undefined>(loaded);
  const eligible = tex.length <= MAX_EQUATION_LENGTH;
  useEffect(() => {
    if (!eligible) return;
    if (loaded) {
      setRenderer(loaded);
      return;
    }
    waiting.add(setRenderer);
    loadMath();
    return () => {
      waiting.delete(setRenderer);
    };
  }, [eligible]);

  const html = useMemo(
    () => renderMath(renderer ?? undefined, tex, display),
    [renderer, tex, display],
  );
  const pending = renderer === undefined && eligible;
  if (deferred && pending) return <span hidden data-search-boundary="" data-search-pending="" />;
  const className = display ? "rk-chat-math-display" : undefined;
  // KaTeX escapes TeX input and blocks link, image and HTML commands with trust disabled.
  return html ? (
    // biome-ignore lint/security/noDangerouslySetInnerHtml: Only the trusted renderer emits markup here.
    <span dir="ltr" className={className} dangerouslySetInnerHTML={{ __html: html }} />
  ) : (
    <span dir="ltr" className={className} data-search-pending={pending ? "" : undefined}>
      {source}
    </span>
  );
}
