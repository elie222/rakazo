import { bestEffort } from "@rakazo/logging/best-effort";
import type { ClipboardEvent, ComponentPropsWithoutRef } from "react";
import { useEffect, useMemo, useState } from "react";
import type { HastNode } from "./table-utils";

type MathRuntime = {
  renderChatMath: (tex: string, displayMode: boolean) => string | undefined;
  handleChatMarkdownCopy: (event: ClipboardEvent<HTMLElement>) => void;
};

let loaded: MathRuntime | undefined;
let loading: Promise<MathRuntime | undefined> | undefined;

function loadMath() {
  loading ??= bestEffort("load chat math renderer", import("./markdown-math-copy.web")).then(
    (module) => {
      if (module) loaded = module;
      else loading = undefined;
      return loaded;
    },
  );
  return loading;
}

export function handleChatMarkdownCopy(event: ClipboardEvent<HTMLElement>): void {
  loaded?.handleChatMarkdownCopy(event);
}

function MarkdownMath({ tex, source, display }: { tex: string; source: string; display: boolean }) {
  const [runtime, setRuntime] = useState(loaded);
  useEffect(() => {
    if (runtime) return;
    let current = true;
    void loadMath().then((next) => {
      if (current && next) setRuntime(next);
    });
    return () => {
      current = false;
    };
  }, [runtime]);

  const html = useMemo(() => runtime?.renderChatMath(tex, display), [runtime, tex, display]);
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
