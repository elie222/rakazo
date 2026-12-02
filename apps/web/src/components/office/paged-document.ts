/**
 * Word and PowerPoint files drawn as HTML in the browser, for the sandboxed viewer.
 *
 * Both libraries build their markup from a file a person or a bot supplied, so the result is
 * shown in `SandboxedHtmlViewer` (an opaque-origin frame under its own CSP), never in the app.
 * Each page is marked with `data-rakazo-page`. A script in the document reports which page is in
 * view and scrolls to the one the app asks for, and draws the column of thumbnails beside the
 * pages, inside the frame, so none of the file's markup ever reaches the app. Only numbers cross
 * the viewer shell: `rakazo-page:position`, `go-to`, `rail` and `rail-width`.
 */

import { RAIL_MAX_SHARE, RAIL_MIN_WIDTH } from "./thumbnail-rail";

export type PagedDocument = { html: string; pageCount: number };

/** The words the thumbnails are read out with, in the reader's language. */
export type PagedLabels = {
  thumbnails: string;
  resize: string;
  thumbnail: (number: number) => string;
};

const PAGE = "data-rakazo-page";

/** Text placed in a script, unable to close it or start markup. */
function scriptText(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

const RAIL_STYLE = `<style>
html { padding-inline-start: calc(var(--rail, 0) * 1px); }
#rk-rail { display: none; position: fixed; inset-block: 0; inset-inline-start: 0; width: calc(var(--rail, 0) * 1px); box-sizing: border-box; overflow-y: auto; overscroll-behavior: contain; padding: 8px 14px 8px 8px; background: #f4f4f5; border-inline-end: 1px solid #dcdce0; font: 12px/1.3 system-ui, sans-serif; color: #52525b; z-index: 10; }
html[data-rail] #rk-rail { display: block; }
#rk-rail button { all: unset; box-sizing: border-box; display: block; width: 100%; margin-bottom: 10px; cursor: pointer; text-align: center; }
#rk-rail .rk-shot { position: relative; width: 100%; overflow: hidden; background: #fff; border-radius: 3px; outline-offset: 2px; box-shadow: 0 1px 2px rgb(0 0 0 / 0.15); }
#rk-rail .rk-shot > * { position: absolute; top: 0; left: 0; margin: 0 !important; box-shadow: none !important; transform-origin: 0 0; pointer-events: none; }
#rk-rail button[aria-current] .rk-shot { outline: 2px solid #18181b; }
#rk-rail button[aria-current] .rk-number { color: #18181b; font-weight: 600; }
#rk-rail button:focus-visible .rk-shot { box-shadow: 0 0 0 4px #a1a1aa; }
#rk-rail .rk-number { display: block; margin-top: 3px; font-variant-numeric: tabular-nums; }
#rk-grip { position: fixed; inset-block: 0; inset-inline-start: calc(var(--rail, 0) * 1px - 6px); width: 6px; cursor: col-resize; touch-action: none; z-index: 11; display: none; }
html[data-rail] #rk-grip { display: block; }
#rk-grip:hover, #rk-grip:focus-visible { background: #c4c4cc; outline: none; }
</style>`;

/**
 * Tracks the page in view and draws the thumbnails. A page the app or a thumbnail sends the reader
 * to stays the page shown until the reader scrolls on their own, so a short last page with a
 * taller one above it is still the one picked. A thumbnail is a copy of its page scaled down with
 * CSS, made only when it scrolls near the rail's view, so a long file costs only what is seen.
 */
function pagedScript(source: string, labels: PagedLabels, pageCount: number): string {
  const words = {
    thumbnails: labels.thumbnails,
    resize: labels.resize,
    pages: Array.from({ length: pageCount }, (_, index) => labels.thumbnail(index + 1)),
  };
  return `<script>(() => {
  const words = ${scriptText(words)};
  const pages = Array.from(document.querySelectorAll("[${PAGE}]"));
  const root = document.documentElement;
  const shown = new Map();
  let current = -1;
  let wanted = -1;
  const rail = document.createElement("nav");
  rail.id = "rk-rail";
  rail.setAttribute("aria-label", words.thumbnails);
  const grip = document.createElement("div");
  grip.id = "rk-grip";
  grip.setAttribute("role", "separator");
  grip.setAttribute("aria-orientation", "vertical");
  grip.setAttribute("aria-label", words.resize);
  grip.tabIndex = 0;
  const sourceOf = ${source};
  const thumbs = pages.map((page, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-label", words.pages[index] || String(index + 1));
    const shot = document.createElement("div");
    shot.className = "rk-shot";
    const from = sourceOf(page);
    const width = from.offsetWidth || 960;
    const height = from.offsetHeight || 540;
    shot.style.aspectRatio = width + " / " + height;
    shot.dataset.width = String(width);
    const number = document.createElement("span");
    number.className = "rk-number";
    number.textContent = String(index + 1);
    button.append(shot, number);
    button.addEventListener("click", () => goTo(index));
    rail.append(button);
    return { button, shot, from, width, made: false };
  });
  const scaleThumbs = () => {
    for (const thumb of thumbs) {
      const copy = thumb.shot.firstElementChild;
      if (copy) copy.style.transform = "scale(" + thumb.shot.clientWidth / thumb.width + ")";
    }
  };
  const lazy = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const thumb = thumbs.find((each) => each.button === entry.target);
      if (!entry.isIntersecting || !thumb || thumb.made) continue;
      thumb.made = true;
      const copy = thumb.from.cloneNode(true);
      copy.removeAttribute("${PAGE}");
      for (const element of [copy, ...copy.querySelectorAll("[id]")]) element.removeAttribute("id");
      copy.setAttribute("aria-hidden", "true");
      copy.style.width = thumb.width + "px";
      copy.style.height = thumb.from.offsetHeight + "px";
      copy.style.transform = "scale(" + thumb.shot.clientWidth / thumb.width + ")";
      thumb.shot.append(copy);
      lazy.unobserve(thumb.button);
    }
  }, { root: rail, rootMargin: "400px 0px" });
  for (const thumb of thumbs) lazy.observe(thumb.button);
  document.body.append(rail, grip);

  const mark = (index) => {
    for (const [each, thumb] of thumbs.entries()) {
      if (each === index) thumb.button.setAttribute("aria-current", "page");
      else thumb.button.removeAttribute("aria-current");
    }
    const button = thumbs[index]?.button;
    if (!button || !root.hasAttribute("data-rail")) return;
    const top = button.offsetTop - 8;
    const bottom = button.offsetTop + button.offsetHeight + 8;
    if (top < rail.scrollTop) rail.scrollTop = top;
    else if (bottom > rail.scrollTop + rail.clientHeight) rail.scrollTop = bottom - rail.clientHeight;
  };
  const report = () => {
    let best = 0;
    let bestHeight = -1;
    for (const [index, height] of shown) if (height > bestHeight) { best = index; bestHeight = height; }
    if (wanted >= 0 && (shown.get(wanted) || 0) > 0) best = wanted;
    if (best !== current) {
      current = best;
      mark(best);
      parent.postMessage({ type: "rakazo-page:position", index: best }, "*");
    }
  };
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) shown.set(pages.indexOf(entry.target), entry.isIntersecting ? entry.intersectionRect.height : 0);
    report();
  }, { threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] });
  for (const page of pages) observer.observe(page);
  const goTo = (index) => {
    if (!pages[index]) return;
    wanted = index;
    pages[index].scrollIntoView({ block: "start" });
    shown.set(index, Math.max(shown.get(index) || 0, 1));
    report();
  };
  // The reader scrolling on their own lets the page in view decide again.
  const release = () => { wanted = -1; };
  addEventListener("wheel", release, { passive: true });
  addEventListener("touchstart", release, { passive: true });
  addEventListener("keydown", (event) => { if (!rail.contains(event.target)) release(); });
  addEventListener("pointerdown", (event) => { if (!rail.contains(event.target) && event.target !== grip) release(); });

  let railWidth = 0;
  const setRail = (width) => {
    const most = Math.max(${RAIL_MIN_WIDTH}, Math.floor(innerWidth * ${RAIL_MAX_SHARE}));
    railWidth = width > 0 ? Math.round(Math.min(most, Math.max(${RAIL_MIN_WIDTH}, width))) : 0;
    root.style.setProperty("--rail", String(railWidth));
    root.toggleAttribute("data-rail", railWidth > 0);
    grip.setAttribute("aria-valuenow", String(railWidth));
    grip.setAttribute("aria-valuemin", "${RAIL_MIN_WIDTH}");
    grip.setAttribute("aria-valuemax", String(most));
    scaleThumbs();
    if (railWidth > 0) mark(current);
  };
  const tellWidth = () => parent.postMessage({ type: "rakazo-page:rail-width", width: railWidth }, "*");
  const rtl = () => getComputedStyle(root).direction === "rtl" ? -1 : 1;
  let drag = null;
  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    drag = { x: event.clientX, width: railWidth };
  });
  grip.addEventListener("pointermove", (event) => {
    if (drag) setRail(drag.width + (event.clientX - drag.x) * rtl());
  });
  const stop = () => { if (drag) { drag = null; tellWidth(); } };
  grip.addEventListener("pointerup", stop);
  grip.addEventListener("pointercancel", stop);
  grip.addEventListener("keydown", (event) => {
    const step = event.key === "ArrowRight" ? 16 : event.key === "ArrowLeft" ? -16 : 0;
    if (!step) return;
    event.preventDefault();
    setRail(railWidth + step * rtl());
    tellWidth();
  });
  addEventListener("resize", () => { if (railWidth > 0) setRail(railWidth); });

  addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== parent || !Number.isInteger(data?.index ?? data?.width)) return;
    if (data.type === "rakazo-page:go-to") goTo(data.index);
    else if (data.type === "rakazo-page:rail") setRail(data.width);
  });
  parent.postMessage({ type: "rakazo-page:ready" }, "*");
})();</script>`;
}

const SLIDE_WIDTH = 960;
const SLIDE_HEIGHT = 540;

/** Each slide drawn at a fixed size and scaled to the frame's width. */
const SLIDE_STYLE = `<style>
:root { color-scheme: light; background: #e9e9ec; }
body { margin: 0; padding: 12px; }
[${PAGE}] { width: 100%; aspect-ratio: ${SLIDE_WIDTH} / ${SLIDE_HEIGHT}; margin: 0 auto 12px; overflow: hidden; background: #fff; box-shadow: 0 1px 3px rgb(0 0 0 / 0.15); }
[${PAGE}] > div { width: ${SLIDE_WIDTH}px; height: ${SLIDE_HEIGHT}px; transform-origin: top left; transform: scale(var(--slide-scale, 1)); }
</style>`;

/** The slides follow the width left to them, which the thumbnail column changes too. */
const SLIDE_SCALE = `<script>(() => {
  const slide = document.querySelector("[${PAGE}]");
  if (!slide) return;
  const fit = () => document.documentElement.style.setProperty("--slide-scale", String(slide.clientWidth / ${SLIDE_WIDTH}));
  new ResizeObserver(fit).observe(slide);
  fit();
})();</script>`;

export async function presentationDocument(
  bytes: Uint8Array,
  labels: PagedLabels,
): Promise<PagedDocument> {
  const { pptxToHtml } = await import("@jvmr/pptx-to-html");
  const slides = await pptxToHtml(bytes.slice().buffer, {
    width: SLIDE_WIDTH,
    height: SLIDE_HEIGHT,
    scaleToFit: true,
    letterbox: true,
  });
  const body = slides.map(
    (slide, index) => `<section ${PAGE}="${index}"><div>${slide}</div></section>`,
  );
  // A thumbnail copies the slide at its drawn size, not as scaled for the frame.
  const script = pagedScript("(page) => page.firstElementChild", labels, slides.length);
  return {
    html: `${SLIDE_STYLE}${RAIL_STYLE}${body.join("")}${SLIDE_SCALE}${script}`,
    pageCount: slides.length,
  };
}

/** The page frame `docx-preview` draws around each page, coloured for the light viewer. */
const DOCUMENT_STYLE = `<style>
:root { color-scheme: light; }
body { margin: 0; }
.docx-wrapper { background: #e9e9ec; padding: 12px; }
.docx-wrapper > section.docx { margin: 0 auto 12px; box-shadow: 0 1px 3px rgb(0 0 0 / 0.15); }
</style>`;

/**
 * Splits a drawn Word section into pages of its own page height. `docx-preview` starts a new
 * page only where the file says so, and a file saved without Word's own layout says nothing,
 * so its pages would be one long page. Paragraphs and tables move whole to the next page once
 * they would run past the bottom margin, the way Word breaks them, near enough to count pages
 * and draw their thumbnails; one taller than a page stays and stretches it.
 */
function paginate(section: HTMLElement): void {
  const article = section.querySelector<HTMLElement>(":scope > article");
  const style = getComputedStyle(section);
  const pageHeight = Number.parseFloat(style.minHeight);
  if (!article || !(pageHeight > 0)) return;
  const others = Array.from(section.children).filter((child) => child !== article);
  const room =
    pageHeight -
    Number.parseFloat(style.paddingTop) -
    Number.parseFloat(style.paddingBottom) -
    others.reduce((sum, child) => sum + (child as HTMLElement).offsetHeight, 0);
  if (!(room > 0)) return;
  const groups: Element[][] = [[]];
  let pageTop = 0;
  for (const child of Array.from(article.children) as HTMLElement[]) {
    const top = child.offsetTop - article.offsetTop;
    const bottom = top + child.offsetHeight;
    const page = groups[groups.length - 1] ?? [];
    if (bottom - pageTop > room && page.length > 0) {
      groups.push([child]);
      pageTop = top;
    } else page.push(child);
  }
  let after: HTMLElement = section;
  for (const group of groups.slice(1)) {
    const next = section.cloneNode(false) as HTMLElement;
    for (const other of others) next.append(other.cloneNode(true));
    const body = article.cloneNode(false) as HTMLElement;
    body.append(...group);
    next.insertBefore(body, next.querySelector(":scope > footer"));
    after.after(next);
    after = next;
  }
}

/**
 * `docx-preview` measures tab stops against laid-out elements, so it draws into a container in
 * this document, kept off screen, and the markup moves into the sandboxed frame. It writes the
 * file's content as text and as `class`, `style`, `href` and `src` attributes only, never as
 * markup or an event handler, and pictures arrive as data URLs.
 */
export async function wordDocument(bytes: Uint8Array, labels: PagedLabels): Promise<PagedDocument> {
  const { renderAsync } = await import("docx-preview");
  const holder = document.createElement("div");
  holder.setAttribute("aria-hidden", "true");
  holder.style.cssText = "position:fixed;left:-100000px;top:0;width:1200px;visibility:hidden";
  const styles = document.createElement("div");
  const pages = document.createElement("div");
  holder.append(styles, pages);
  document.body.append(holder);
  try {
    await renderAsync(bytes, pages, styles, {
      inWrapper: true,
      breakPages: true,
      ignoreLastRenderedPageBreak: true,
      useBase64URL: true,
      renderComments: false,
      experimental: false,
    });
    // A link in the file is shown, never followed; one that is not a web or mail address
    // (`javascript:`, a file path) loses its target, so the markup carries nothing to run.
    for (const link of pages.querySelectorAll("a[href]")) {
      if (!/^(https?:|mailto:|#)/i.test(link.getAttribute("href") ?? ""))
        link.removeAttribute("href");
    }
    for (const section of pages.querySelectorAll<HTMLElement>("section.docx")) paginate(section);
    const sections = pages.querySelectorAll("section.docx");
    for (const [index, section] of sections.entries()) section.setAttribute(PAGE, String(index));
    const script = pagedScript("(page) => page", labels, sections.length);
    return {
      html: `${DOCUMENT_STYLE}${RAIL_STYLE}${styles.innerHTML}${pages.innerHTML}${script}`,
      pageCount: sections.length,
    };
  } finally {
    holder.remove();
  }
}
