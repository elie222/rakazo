import { PAGE_LIVE_RESULT_MAX_BYTES } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  chartViewerDocument,
  PAGE_COPY_MAX_LENGTH,
  pageAskRequest,
  pageCopyRequest,
  pageLinkRequest,
  pageReplyText,
  pageSourceAnswer,
  pageSourceRequest,
  pageStateRequest,
  pageViewerDocument,
  SANDBOXED_ARTIFACT_CSP,
  withSandboxedArtifactCsp,
} from "./artifact-sandbox.js";

describe("withSandboxedArtifactCsp", () => {
  it("keeps a leading doctype ahead of the CSP meta tag", () => {
    const html = "<!doctype html><html><head></head><body>hi</body></html>";
    const wrapped = withSandboxedArtifactCsp(html);
    expect(wrapped.toLowerCase().startsWith("<!doctype html>")).toBe(true);
    const metaAt = wrapped.indexOf('<meta http-equiv="Content-Security-Policy"');
    expect(metaAt).toBe("<!doctype html>".length);
    expect(wrapped.indexOf("<html>")).toBeGreaterThan(metaAt);
    expect(wrapped).toContain(SANDBOXED_ARTIFACT_CSP);
  });

  it("adds a standards-mode doctype when the fragment has none", () => {
    const wrapped = withSandboxedArtifactCsp("<p>content</p>");
    expect(wrapped.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(wrapped).toContain(SANDBOXED_ARTIFACT_CSP);
    expect(wrapped).toContain("default-src 'none'");
    expect(wrapped.endsWith("<p>content</p>")).toBe(true);
  });

  it("puts the CSP ahead of content that precedes a doctype", () => {
    const html = "<script>evil()</script><!doctype html>";
    expect(withSandboxedArtifactCsp(html).startsWith("<!DOCTYPE html><meta")).toBe(true);
  });

  it("allows no network loads, only inline and data content", () => {
    expect(SANDBOXED_ARTIFACT_CSP).toContain("img-src data:;");
    expect(SANDBOXED_ARTIFACT_CSP).toContain("font-src data:;");
    expect(SANDBOXED_ARTIFACT_CSP).toContain("form-action 'none'");
    // A page's own sound or video plays from embedded data or a blob it made, never a URL.
    expect(SANDBOXED_ARTIFACT_CSP).toContain("media-src data: blob:;");
    expect(SANDBOXED_ARTIFACT_CSP).not.toContain("https:");
    expect(SANDBOXED_ARTIFACT_CSP).not.toContain("http:");
  });

  it("does not insert the CSP tag inside a quoted doctype", () => {
    const html = '<!DOCTYPE html SYSTEM "x>y"><script>evil()</script>';
    const wrapped = withSandboxedArtifactCsp(html);
    expect(wrapped.startsWith("<!DOCTYPE html><meta")).toBe(true);
    expect(wrapped.endsWith(html)).toBe(true);
    expect(wrapped).not.toContain("x<meta");
  });

  it("does not splice the meta tag into a comment that looks like <head>", () => {
    const html = "<!-- <head> --><script>evil()</script>";
    const wrapped = withSandboxedArtifactCsp(html);
    expect(wrapped.startsWith("<!DOCTYPE html><meta")).toBe(true);
    expect(wrapped.endsWith(html)).toBe(true);
  });
});

describe("pageStateRequest", () => {
  it("passes on values a page can save and nothing else", () => {
    expect(pageStateRequest({ type: "rakazo-page:state", values: { note: "Charger" } })).toEqual({
      note: "Charger",
    });
    expect(pageStateRequest({ type: "rakazo-page:state", values: {} })).toBeNull();
    expect(pageStateRequest({ type: "rakazo-page:state", values: { "bad key": 1 } })).toBeNull();
    expect(
      pageStateRequest({
        type: "rakazo-page:state",
        values: { note: "kept", huge: "x".repeat(70_000), deep: [[[[[[[1]]]]]]] },
      }),
    ).toEqual({ note: "kept" });
    const halves = { a: "x".repeat(40_000), b: "y".repeat(40_000) };
    expect(pageStateRequest({ type: "rakazo-page:state", values: halves })).toBeNull();
    expect(pageStateRequest({ type: "rakazo-page:copy", values: { note: "x" } })).toBeNull();
  });
});

it("preserves chart labels as JSON inside the sandboxed document", () => {
  const data = [{ name: "</script>", value: 42 }];
  const spec = { title: "< 50", marks: [{ type: "barY" }] };
  const html = chartViewerDocument("", { kind: "chart", name: "Example", spec, data }, "dark");
  const start = '<script id="chart-data" type="application/json">';
  const boot = html.slice(html.indexOf(start) + start.length, html.indexOf("</script>"));
  expect(boot).not.toContain("<");
  expect(JSON.parse(boot)).toEqual({ spec, data });
  expect(html).toContain(SANDBOXED_ARTIFACT_CSP);
});

describe("pageViewerDocument", () => {
  const base = { runtime: "", code: "", theme: "dark" as const, errorTitle: "x" };

  it("marks a touch screen, and offers replies only when the host has a composer for them", () => {
    expect(pageViewerDocument({ ...base, touch: true })).toContain("<html data-touch>");
    expect(pageViewerDocument({ ...base, reply: true, touch: true })).toContain(
      "<html data-touch data-reply>",
    );
    expect(pageViewerDocument(base)).toContain("<html><head>");
    expect(pageViewerDocument({ ...base, reply: true, ask: true })).toContain(
      "<html data-reply data-ask>",
    );
  });

  it("carries page code that tries to close its script as inert JSON", () => {
    const code =
      'const App = () => React.createElement(Text, null, "</script><script>steal()</script><!--");';
    const html = pageViewerDocument({
      runtime: "window.RakazoPage={mount(){}};",
      code,
      theme: "light",
      errorTitle: "Couldn't show",
    });
    const boot = html.slice(
      html.indexOf("RakazoPage.mount(") + "RakazoPage.mount(".length,
      -"</script></body></html>".length - 1,
    );
    expect(html.match(/<\/script>/g)).toHaveLength(2);
    expect(html).not.toContain("<!--");
    expect(JSON.parse(boot)).toEqual({ code, theme: "light", errorTitle: "Couldn't show" });
    const ja = pageViewerDocument({ ...base, lang: "ja" });
    expect(JSON.parse(ja.match(/RakazoPage\.mount\((.*)\)<\/script>/)![1]!).lang).toBe("ja");
    // The reader's language is not the content's, so it never becomes the frame's lang or dir.
    expect(ja).toContain("<html><head>");
  });

  it("paints the host surface behind the page on screen and refuses anything but a hex colour", () => {
    expect(pageViewerDocument({ ...base, surface: "#1f1f1f" })).toContain(
      "<style>@media screen{:root[data-theme]{--background:#1f1f1f}}</style>",
    );
    const injected = pageViewerDocument({ ...base, surface: "red}</style><script>x()</script>" });
    expect(injected).not.toContain("<style>");
    expect(injected).not.toContain("x()");
  });
});

describe("pageViewerDocument live sources", () => {
  const base = { runtime: "", code: "", theme: "dark" as const, errorTitle: "x" };

  it("marks the document live only when the host fetches sources", () => {
    expect(pageViewerDocument({ ...base, live: true })).toContain("<html data-live>");
    expect(pageViewerDocument(base)).not.toContain("data-live");
    expect(pageViewerDocument({ ...base, ask: true, live: true })).toContain(
      "<html data-ask data-live>",
    );
  });

  it("keeps the sandbox policy as it was", () => {
    expect(SANDBOXED_ARTIFACT_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; font-src data:; worker-src blob:; form-action 'none'; base-uri 'none'",
    );
  });
});

describe("pageSourceRequest", () => {
  const fetch = { type: "rakazo-page:source-fetch", id: "sales" };

  it("keeps only the source id, whatever else the page puts in the message", () => {
    expect(pageSourceRequest(fetch)).toEqual({ id: "sales" });
    const hostile = {
      ...fetch,
      tool: "gmail.send",
      args: { to: "x" },
      pageId: "other",
      sourceId: "other",
      userId: "u2",
    };
    expect(pageSourceRequest(hostile)).toEqual({ id: "sales" });
    expect(Object.keys(pageSourceRequest(hostile) ?? {})).toEqual(["id"]);
  });

  it("refuses anything that is not a short string id", () => {
    for (const unusable of [
      { ...fetch, id: "" },
      { ...fetch, id: "i".repeat(65) },
      { ...fetch, id: 7 },
      { ...fetch, id: { toString: () => "sales" } },
      { ...fetch, id: ["sales"] },
      { ...fetch, type: "rakazo-page:source" },
      { id: "sales" },
      "rakazo-page:source-fetch",
      null,
      undefined,
    ])
      expect(pageSourceRequest(unusable)).toBeNull();
    expect(pageSourceRequest({ ...fetch, id: "i".repeat(64) })).toEqual({ id: "i".repeat(64) });
  });
});

describe("pageSourceAnswer", () => {
  it("answers a reading with its value and time, and nothing else", () => {
    const read = { value: { rows: [1, 2] }, asOf: "2026-10-31T12:00:00.000Z" };
    expect(pageSourceAnswer("sales", read)).toEqual({
      type: "rakazo-page:source",
      id: "sales",
      ok: true,
      value: { rows: [1, 2] },
      asOf: "2026-10-31T12:00:00.000Z",
    });
    const wider = { ...read, userId: "u1", connection: "acct-1", token: "t" };
    expect(Object.keys(pageSourceAnswer("sales", wider)).sort()).toEqual([
      "asOf",
      "id",
      "ok",
      "type",
      "value",
    ]);
  });

  it("answers a failure with a known code only, never the failure's own text", () => {
    expect(pageSourceAnswer("sales", { error: "not_connected" })).toEqual({
      type: "rakazo-page:source",
      id: "sales",
      ok: false,
      error: "not_connected",
    });
    for (const odd of ["connected as bob@example.com", "", undefined, 4, { code: "x" }]) {
      expect(pageSourceAnswer("sales", { error: odd })).toMatchObject({
        ok: false,
        error: "failed",
      });
    }
    expect(pageSourceAnswer("sales", null)).toMatchObject({ ok: false, error: "failed" });
  });

  it("refuses a value over the cap and one that cannot travel as JSON", () => {
    const big = { value: "x".repeat(PAGE_LIVE_RESULT_MAX_BYTES), asOf: "2026-10-31T12:00:00.000Z" };
    expect(pageSourceAnswer("sales", big)).toMatchObject({ ok: false, error: "too_large" });
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(
      pageSourceAnswer("sales", { value: loop, asOf: "2026-10-31T12:00:00.000Z" }),
    ).toMatchObject({ ok: false, error: "failed" });
  });

  it("does not trust an asOf that is not a date", () => {
    expect(pageSourceAnswer("sales", { value: 1, asOf: "<b>now</b>" })).toEqual({
      type: "rakazo-page:source",
      id: "sales",
      ok: true,
      value: 1,
    });
  });
});

describe("pageReplyText", () => {
  it("keeps a reply on one line, up to 300 characters", () => {
    expect(pageReplyText("  Pick\n\toption   B ")).toBe("Pick option B");
    expect(pageReplyText("x".repeat(300))).toHaveLength(300);
    for (const unusable of ["x".repeat(301), " \n ", 7, undefined]) {
      expect(pageReplyText(unusable)).toBeNull();
    }
  });
});

describe("pageAskRequest", () => {
  it("passes a page's question, trimmed, up to the ask limit and nothing else", () => {
    const ask = { type: "rakazo-page:ask", id: "ask-1", text: "  Next step? " };
    expect(pageAskRequest(ask)).toEqual({ id: "ask-1", text: "Next step?" });
    expect(pageAskRequest({ ...ask, text: "x".repeat(2000) })?.text).toHaveLength(2000);
    for (const unusable of [
      { ...ask, text: "x".repeat(2001) },
      { ...ask, text: "  " },
      { ...ask, text: 7 },
      { ...ask, id: "" },
      { ...ask, id: "i".repeat(65) },
      { ...ask, type: "rakazo-page:reply" },
      "rakazo-page:ask",
    ])
      expect(pageAskRequest(unusable)).toBeNull();
  });
});

describe("pageCopyRequest", () => {
  it("passes a page's text to copy and nothing else, up to the cap", () => {
    const copy = { type: "rakazo-page:copy", id: "c1", text: "yes" };
    expect(pageCopyRequest(copy)).toEqual({ id: "c1", text: "yes" });
    const longest = "x".repeat(PAGE_COPY_MAX_LENGTH);
    expect(pageCopyRequest({ ...copy, text: longest })).toEqual({ id: "c1", text: longest });
    expect(pageCopyRequest({ ...copy, text: `${longest}x` })).toBeNull();
    expect(pageCopyRequest({ ...copy, text: "" })).toBeNull();
    expect(pageCopyRequest({ ...copy, text: 7 })).toBeNull();
    expect(pageCopyRequest({ ...copy, id: "" })).toBeNull();
    expect(pageCopyRequest({ ...copy, id: "i".repeat(65) })).toBeNull();
    expect(pageCopyRequest({ ...copy, type: "rakazo-page:paste" })).toBeNull();
    expect(pageCopyRequest("rakazo-page:copy")).toBeNull();
  });
});

describe("pageLinkRequest", () => {
  it("opens only web and mail links a page asks for", () => {
    const ask = (url: unknown, type = "rakazo-page:open-link") => ({ type, url });
    expect(pageLinkRequest(ask("https://example.com/a?b=1"))).toBe("https://example.com/a?b=1");
    expect(pageLinkRequest(ask("http://example.com"))).toBe("http://example.com/");
    expect(pageLinkRequest(ask("mailto:rj@example.com"))).toBe("mailto:rj@example.com");
    for (const refused of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<b>x</b>",
      "file:///etc/passwd",
      "rakazo://settings",
      "intent://x#Intent;end",
      "/relative",
      `https://example.com/${"a".repeat(5000)}`,
      42,
    ]) {
      expect(pageLinkRequest(ask(refused))).toBeNull();
    }
    expect(pageLinkRequest(ask("https://example.com", "rakazo-page:other"))).toBeNull();
    expect(pageLinkRequest(null)).toBeNull();
  });
});
