import type { ResolvedAppearance } from "@rakazo/ui-tokens";
import { useEffect, useState, useSyncExternalStore } from "react";

type DiagramImage = NonNullable<ReturnType<typeof import("./mermaid").mermaidSvgImage>>;

// Mermaid keeps one global config, so one diagram renders at a time with its own theme.
let renderQueue: Promise<unknown> = Promise.resolve();

function inTurn<T>(task: () => Promise<T>): Promise<T> {
  const run = renderQueue.then(task, task);
  renderQueue = run.catch(() => undefined);
  return run;
}

export const MERMAID_RENDER_TIMEOUT_MS = 15_000;

const MAX_RENDERED = 64;
// Source that does not parse is remembered as null, so it is not parsed again on every redraw.
const rendered = new Map<string, DiagramImage | null>();
let renderCount = 0;

function renderKey(source: string, appearance: ResolvedAppearance) {
  return `${appearance}\n${source}`;
}

function remember(key: string, image: DiagramImage | null) {
  rendered.delete(key);
  rendered.set(key, image);
  if (rendered.size > MAX_RENDERED) {
    const oldest = rendered.keys().next().value;
    if (oldest !== undefined) rendered.delete(oldest);
  }
}

/** Null means show source. A successful parse without drawing leaves the image undefined. */
export function renderMermaidImage(
  source: string,
  appearance: ResolvedAppearance,
  parseOnly = false,
  signal?: AbortSignal,
): Promise<DiagramImage | null | undefined> {
  const key = renderKey(source, appearance);
  const known = rendered.get(key);
  if (known !== undefined) return Promise.resolve(known);
  return inTurn(async () => {
    if (signal?.aborted) return undefined;
    // The same diagram twice on screen queues twice; the second takes the first one's drawing.
    const drawn = rendered.get(key);
    if (drawn !== undefined) return drawn;
    const load = import("./mermaid-draw.web");
    const id = `rk-mermaid-${++renderCount}`;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      // Mermaid measures in a scratch node on <body>; a throw can leave it behind.
      document.getElementById(id)?.remove();
      document.getElementById(`d${id}`)?.remove();
    };
    const draw = async () => {
      const { drawDiagram } = await load;
      if (signal?.aborted) return undefined;
      if (timedOut) return null;
      return drawDiagram(
        id,
        source,
        appearance,
        parseOnly,
        () => timedOut || !!signal?.aborted,
      ).finally(cleanup);
    };
    try {
      const image = await Promise.race([
        draw(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, MERMAID_RENDER_TIMEOUT_MS);
        }),
      ]);
      // A later mount may retry a timed-out chunk load or render.
      if (!timedOut && image !== undefined) remember(key, image);
      return image;
    } finally {
      clearTimeout(timer);
      cleanup();
    }
  });
}

function readAppearance(): ResolvedAppearance {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function subscribeAppearance(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

/** No result while pending. A successful parse-only result has no image; null means show source. */
export function useMermaidImage(source: string, parseOnly = false) {
  const appearance = useSyncExternalStore<ResolvedAppearance>(
    subscribeAppearance,
    readAppearance,
    () => "dark",
  );
  const key = renderKey(source, appearance);
  const [result, setResult] = useState<{ key: string; image: DiagramImage | null | undefined }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    renderMermaidImage(source, appearance, parseOnly, signal).then(
      (image) => {
        if (!signal.aborted) setResult({ key, image });
      },
      () => {
        if (!signal.aborted) setResult({ key, image: null });
      },
    );
    return () => controller.abort();
  }, [source, appearance, key, parseOnly]);
  if (result?.key === key && (parseOnly || result.image !== undefined)) return result;
  const image = rendered.get(key);
  return image === undefined ? undefined : { key, image };
}
