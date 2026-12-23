import { bestEffort } from "@rakazo/logging/best-effort";
import type katex from "katex";
import type { ComponentPropsWithoutRef } from "react";
import { useEffect, useMemo, useState } from "react";
import type { HastNode } from "./table-utils";

type Katex = typeof katex;

const MAX_EQUATION_LENGTH = 4096;

let loaded: Katex | undefined;
let loading: Promise<Katex | undefined> | undefined;

function loadMath() {
  loading ??= bestEffort("load chat math renderer", import("katex")).then((module) => {
    if (module) loaded = module.default;
    else loading = undefined;
    return loaded;
  });
  return loading;
}

function normalizeKatexTex(tex: string): string {
  return tex
    .replace(/\r\n?/g, "\n")
    .replace(/\\begin\{(eqnarray|multline)\*?\}/g, "\\begin{aligned}")
    .replace(/\\end\{(eqnarray|multline)\*?\}/g, "\\end{aligned}")
    .replace(/\\(?:begin|end)\{equation\*?\}/g, "")
    .replace(/\\label\{[^{}]*\}/g, "")
    .replace(/\\(?:nonumber|notag)\b/g, "");
}

function renderMath(renderer: Katex | undefined, tex: string, displayMode: boolean) {
  if (!renderer || !tex || tex.length > MAX_EQUATION_LENGTH) return undefined;
  const normalized = normalizeKatexTex(tex);
  if (!normalized.trim()) return undefined;
  try {
    return renderer.renderToString(normalized, {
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

function MarkdownMath({ tex, source, display }: { tex: string; source: string; display: boolean }) {
  const [renderer, setRenderer] = useState(loaded);
  useEffect(() => {
    if (renderer) return;
    let current = true;
    void loadMath().then((next) => {
      if (current && next) setRenderer(next);
    });
    return () => {
      current = false;
    };
  }, [renderer]);

  const html = useMemo(() => renderMath(renderer, tex, display), [renderer, tex, display]);
  const className = display ? "rk-chat-math-display" : undefined;
  const kind = display ? "block" : "inline";
  // KaTeX escapes TeX input and blocks link, image and HTML commands with trust disabled.
  return html ? (
    <span
      dir="ltr"
      className={className}
      data-math={kind}
      data-math-source={source}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: Only the trusted renderer emits markup here.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  ) : (
    <span dir="ltr" className={className} data-math={kind} data-math-source={source}>
      {source}
    </span>
  );
}

function hastText(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(hastText).join("");
}

export function MarkdownSpan({
  node,
  children,
  ...props
}: ComponentPropsWithoutRef<"span"> & { node?: HastNode }) {
  const display = node?.properties?.["data-math"];
  const source = node?.properties?.["data-math-source"];
  if ((display === "inline" || display === "block") && typeof source === "string") {
    return <MarkdownMath tex={hastText(node)} source={source} display={display === "block"} />;
  }
  return <span {...props}>{children}</span>;
}
