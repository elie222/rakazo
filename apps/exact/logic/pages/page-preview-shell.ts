import { PAGE_PREVIEW_SCROLL_MESSAGE } from "@rakazo/core/page-viewer";

// The shell only relays preview geometry to Exact and scroll offsets to the opaque page.
export function scrollablePagePreview(document: string): string {
  const data = JSON.stringify(document).replace(/</g, "\\u003c");
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; font-src data:; frame-src about:; form-action 'none'; base-uri 'none'">
<meta name="referrer" content="no-referrer"><style>html,body{width:100%;height:100%;margin:0;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style>
</head><body><iframe title="Page preview" sandbox="allow-scripts"></iframe><script>
(() => {
  const frame = document.querySelector("iframe");
  let lastExtent = -1;
  let top = 0;
  const sendScroll = () => frame.contentWindow.postMessage({type:"${PAGE_PREVIEW_SCROLL_MESSAGE}", top}, "*");
  addEventListener("message", (event) => {
    if (event.source === frame.contentWindow) {
      const report = event.data;
      if (report?.type !== "rakazo-page:height") return;
      const height = report.scrollHeight ?? report.height;
      if (typeof height !== "number" || !Number.isFinite(height) || height < 0) return;
      const extent = Math.min(1000000, Math.ceil(height));
      if (extent !== lastExtent) {
        lastExtent = extent;
        parent.postMessage("preview-height:" + extent, "*");
      }
      sendScroll();
      return;
    }
    if (event.source !== parent || typeof event.data !== "string" || !event.data.startsWith("preview-scroll:")) return;
    const offset = Number(event.data.slice("preview-scroll:".length));
    if (!Number.isFinite(offset) || offset < 0 || offset > 1000000) return;
    top = offset;
    sendScroll();
  });
  frame.srcdoc = ${data};
})();
</script></body></html>`;
}
