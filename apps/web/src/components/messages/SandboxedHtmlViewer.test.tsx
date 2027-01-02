// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import { HTML_VIEWER_PATH } from "@rakazo/contracts/content-security-policy";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PREVIEW_CSP, SandboxedHtmlViewer } from "./SandboxedHtmlViewer";

const shell = readFileSync(
  path.join(import.meta.dirname, "../../../public", HTML_VIEWER_PATH),
  "utf8",
);

async function render(
  html: string,
  previewScrollTop?: number,
  onEscape?: () => void,
  allowPrint?: boolean,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <SandboxedHtmlViewer
        title="Notes"
        html={html}
        allowPrint={allowPrint}
        previewScrollTop={previewScrollTop}
        onEscape={onEscape}
      />,
    );
  });
  const iframe = container.querySelector("iframe");
  if (!iframe?.contentWindow) throw new Error("viewer frame missing");
  const postMessage = vi.spyOn(iframe.contentWindow, "postMessage").mockImplementation(() => {});
  return {
    iframe,
    postMessage,
    async load() {
      await act(async () => {
        iframe.dispatchEvent(new Event("load"));
      });
    },
    async rerender(next: string, scrollTop?: number) {
      await act(async () => {
        root.render(<SandboxedHtmlViewer title="Notes" html={next} previewScrollTop={scrollTop} />);
      });
    },
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    },
  };
}

it("loads the shell from the network so it does not inherit the app's CSP", async () => {
  const view = await render("<p>Hello</p>");

  expect(view.iframe.getAttribute("src")).toBe(HTML_VIEWER_PATH);
  expect(view.iframe.hasAttribute("srcdoc")).toBe(false);
  expect(view.iframe.getAttribute("sandbox")).toBe("allow-scripts");
  expect(view.iframe.hasAttribute("allow")).toBe(false);
  expect(view.iframe.getAttribute("referrerpolicy")).toBe("no-referrer");

  await view.cleanup();

  const printable = await render("<p>Report</p>", undefined, undefined, true);
  expect(printable.iframe.getAttribute("sandbox")).toBe("allow-scripts allow-modals");
  await printable.cleanup();
});

it("posts the guarded preview once the shell loads, and again on change or reload", async () => {
  const view = await render('<img src="https://example.invalid/pixel.png">');
  expect(view.postMessage).not.toHaveBeenCalled();

  await view.load();
  const [document, target] = view.postMessage.mock.calls[0] ?? [];
  expect(target).toBe("*");
  expect(document).toContain(
    `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">`,
  );
  expect(document).toContain('<meta name="referrer" content="no-referrer">');
  expect(document).toContain("https://example.invalid/pixel.png");
  expect(document).not.toContain("rakazo-page:scroll-preview");

  await view.rerender("<p>Next</p>");
  expect(view.postMessage.mock.lastCall?.[0]).toContain("<p>Next</p>");
  await view.load();
  expect(view.postMessage).toHaveBeenCalledTimes(3);

  await view.cleanup();
});

it("scrolls a Page card without replacing its sandboxed document", async () => {
  const html = "<p>Long Page</p>";
  const view = await render(html, 0);
  await view.load();
  expect(view.postMessage.mock.lastCall?.[0]).toContain("rakazo-page:scroll-preview");
  view.postMessage.mockClear();

  await view.rerender(html, 120);
  const scroll = { type: "rakazo-page:scroll-preview", top: 120 };
  expect(view.postMessage.mock.calls).toEqual([[scroll, "*"]]);

  const height = { type: "rakazo-page:height", height: 400 };
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", { source: window, data: height }));
    window.dispatchEvent(
      new MessageEvent("message", { source: view.iframe.contentWindow, data: height }),
    );
  });
  expect(view.postMessage.mock.calls).toEqual([
    [scroll, "*"],
    [scroll, "*"],
  ]);
  await view.cleanup();
});

it("keeps the nested preview opaque and blocks remote images, media and fonts", () => {
  const preview = shell.match(/<iframe id="preview"[^>]*>/)?.[0] ?? "";
  expect(preview).toContain('sandbox="allow-scripts allow-modals allow-pointer-lock"');
  expect(preview).toContain('allow="fullscreen *"');
  expect(preview).toContain('referrerpolicy="no-referrer"');
  expect(preview).toContain(`csp="${PREVIEW_CSP}"`);
  expect(PREVIEW_CSP).toContain("img-src data:");
  expect(PREVIEW_CSP).toContain("font-src data:");
  expect(PREVIEW_CSP).not.toMatch(/img-src[^;]*https:/);
  expect(PREVIEW_CSP).not.toMatch(/font-src[^;]*https:/);
  expect(PREVIEW_CSP).toMatch(/media-src data: blob:;/);
  expect(PREVIEW_CSP).not.toMatch(/https?:/);
  // The srcdoc also inherits the shell's own policy, so embedded pictures and media need it there.
  const shellPolicy =
    shell.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)?.[1] ?? "";
  expect(shellPolicy).toContain("img-src data:;");
  expect(shellPolicy).toContain("media-src data: blob:;");
  expect(shellPolicy).not.toMatch(/https?:/);
  expect(shell).not.toContain("allow-same-origin");
});

it("renders only string messages from the embedding app", () => {
  const script = shell.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
  if (!script) throw new Error("shell script missing");
  const run = (embedded: boolean) => {
    const preview = { srcdoc: "", contentWindow: { postMessage: vi.fn() } };
    const self = {};
    const parent = embedded ? {} : self;
    let listener: ((event: { source: unknown; data: unknown }) => void) | undefined;
    new Function("addEventListener", "parent", "window", "document", script)(
      (_type: string, handler: typeof listener) => {
        listener = handler;
      },
      parent,
      self,
      { getElementById: () => preview },
    );
    return {
      preview,
      parent,
      send: (source: unknown, data: unknown) => listener?.({ source, data }),
    };
  };

  const shellFrame = run(true);
  shellFrame.send({}, "<p>from another frame</p>");
  shellFrame.send(shellFrame.parent, { html: "<p>object</p>" });
  expect(shellFrame.preview.srcdoc).toBe("");
  shellFrame.send(shellFrame.parent, "<p>Hello</p>");
  // The gesture guard goes first, ahead of anything the page runs.
  expect(shellFrame.preview.srcdoc).toMatch(
    /^<script>[^<]*rakazo-page:gesture[^<]*<\/script><p>Hello<\/p>$/,
  );

  const scroll = { type: "rakazo-page:scroll-preview", top: 120 };
  shellFrame.send({}, scroll);
  shellFrame.send(shellFrame.preview.contentWindow, scroll);
  shellFrame.send(shellFrame.parent, { ...scroll, top: -1 });
  shellFrame.send(shellFrame.parent, { ...scroll, top: Infinity });
  expect(shellFrame.preview.contentWindow.postMessage).not.toHaveBeenCalled();
  shellFrame.send(shellFrame.parent, scroll);
  expect(shellFrame.preview.contentWindow.postMessage.mock.calls).toEqual([[scroll, "*"]]);

  const topLevel = run(false);
  topLevel.send(topLevel.parent, "<p>Opened directly</p>");
  expect(topLevel.preview.srcdoc).toBe("");
});

it("passes up only the id of a live source request from its own frame, and rebuilds the answer", () => {
  const script = shell.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
  if (!script) throw new Error("shell script missing");
  const preview = { srcdoc: "", contentWindow: { postMessage: vi.fn() } };
  const posted: unknown[] = [];
  const parent = { postMessage: (message: unknown) => posted.push(message) };
  let listener: ((event: { source: unknown; data: unknown }) => void) | undefined;
  new Function("addEventListener", "parent", "window", "document", script)(
    (_type: string, handler: typeof listener) => {
      listener = handler;
    },
    parent,
    {},
    { getElementById: () => preview },
  );
  const fetch = { type: "rakazo-page:source-fetch", id: "sales" };
  const page = (data: unknown) => listener?.({ source: preview.contentWindow, data });
  const app = (data: unknown) => listener?.({ source: parent, data });

  listener?.({ source: {}, data: fetch });
  listener?.({ source: parent, data: fetch });
  page({ ...fetch, id: 4 });
  page({ ...fetch, id: "" });
  page({ ...fetch, id: "i".repeat(65) });
  expect(posted).toEqual([]);
  page({
    ...fetch,
    tool: "stripe_delete_customer",
    args: { id: "cus_1" },
    version: 9,
    gesture: "k:1",
  });
  expect(posted).toEqual([fetch]);
  expect(Object.keys(posted[0] as object).sort()).toEqual(["id", "type"]);

  const answered = () => preview.contentWindow.postMessage.mock.calls.map(([message]) => message);
  const asOf = "2026-10-31T12:00:00.000Z";
  app({
    type: "rakazo-page:source",
    id: "sales",
    ok: true,
    value: { a: 1 },
    asOf,
    token: "secret",
  });
  app({
    type: "rakazo-page:source",
    id: "sales",
    ok: false,
    error: "not_connected",
    detail: "acct_9",
  });
  app({
    type: "rakazo-page:source",
    id: "sales",
    ok: false,
    error: "Alice's account acct_9 failed",
  });
  app({ type: "rakazo-page:source", id: "sales", ok: true, value: "x".repeat(300_000) });
  expect(answered()).toEqual([
    { type: "rakazo-page:source", id: "sales", ok: true, value: { a: 1 }, asOf },
    { type: "rakazo-page:source", id: "sales", ok: false, error: "not_connected" },
    { type: "rakazo-page:source", id: "sales", ok: false, error: "failed" },
    { type: "rakazo-page:source", id: "sales", ok: false, error: "too_large" },
  ]);
  preview.contentWindow.postMessage.mockClear();
  listener?.({
    source: preview.contentWindow,
    data: { type: "rakazo-page:source", id: "sales", ok: true, value: 1 },
  });
  listener?.({ source: {}, data: { type: "rakazo-page:source", id: "sales", ok: true, value: 1 } });
  expect(answered()).toEqual([]);
});

it("vouches for one click or key the guard saw, never a forged, stale or inactive one", () => {
  const script = shell.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
  if (!script) throw new Error("shell script missing");
  const preview = { srcdoc: "", contentWindow: {} };
  const posted: { type?: string; gesture?: unknown }[] = [];
  const parent = { postMessage: (message: (typeof posted)[number]) => posted.push(message) };
  const activation = { isActive: true };
  vi.stubGlobal("navigator", { userActivation: activation });
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  let listener: ((event: { source: unknown; data: unknown }) => void) | undefined;
  new Function("addEventListener", "parent", "window", "document", script)(
    (_type: string, handler: typeof listener) => {
      listener = handler;
    },
    parent,
    {},
    { getElementById: () => preview },
  );
  listener?.({ source: parent, data: "<p>Page</p>" });
  const key = /key = "([^"]+)"/.exec(preview.srcdoc)?.[1];
  const page = (data: object) => listener?.({ source: preview.contentWindow, data });
  const gesture = (value = key) => page({ type: "rakazo-page:gesture", key: value });
  const copy = (id: string) => page({ type: "rakazo-page:copy", id, text: id });

  copy("on load");
  gesture("forged");
  copy("forged");
  gesture();
  copy("first");
  copy("same click");
  const dimensions = { type: "rakazo-page:height", height: 300, scrollHeight: 900 };
  listener?.({ source: {}, data: dimensions });
  page({ ...dimensions, stray: "ignored" });
  page({ ...dimensions, height: 400, scrollHeight: Infinity });
  gesture();
  copy("next click");
  now.mockReturnValue(1_001_001);
  copy("a second later");
  // A gesture while the shell is not active counts for nothing.
  activation.isActive = false;
  gesture();
  copy("inactive");
  activation.isActive = true;
  copy("after an inactive gesture");
  gesture();
  copy("fresh click");

  expect(posted.map((message) => message.gesture)).toEqual([
    null,
    null,
    `${key}:1`,
    `${key}:1`,
    undefined,
    undefined,
    `${key}:2`,
    null,
    null,
    null,
    `${key}:3`,
  ]);
  expect(posted.filter(({ type }) => type === "rakazo-page:height")).toEqual([
    dimensions,
    { type: "rakazo-page:height", height: 400 },
  ]);

  // Escape passes up with the guard's own key even after transient user activation expires.
  posted.length = 0;
  page({ type: "rakazo-page:escape", key: "forged" });
  page({ type: "rakazo-page:escape" });
  activation.isActive = false;
  page({ type: "rakazo-page:escape", key });
  activation.isActive = true;
  page({ type: "rakazo-page:escape", key });
  expect(posted).toEqual([{ type: "rakazo-page:escape" }, { type: "rakazo-page:escape" }]);

  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("calls onEscape only for an escape message from its focused viewer frame", async () => {
  const onEscape = vi.fn();
  const otherButton = document.createElement("button");
  document.body.append(otherButton);
  const view = await render("<p>Hello</p>", undefined, onEscape);
  try {
    await act(async () => {
      // Unfocused frame is ignored even from the right source.
      otherButton.focus();
      window.dispatchEvent(
        new MessageEvent("message", {
          source: view.iframe.contentWindow,
          data: { type: "rakazo-page:escape" },
        }),
      );
      // Wrong source is ignored even when the frame is focused.
      view.iframe.focus();
      window.dispatchEvent(
        new MessageEvent("message", { source: window, data: { type: "rakazo-page:escape" } }),
      );
    });
    expect(onEscape).not.toHaveBeenCalled();

    view.iframe.focus();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: view.iframe.contentWindow,
          data: { type: "rakazo-page:escape" },
        }),
      );
    });
    expect(onEscape).toHaveBeenCalledOnce();
  } finally {
    otherButton.remove();
    await view.cleanup();
  }
});

function firstInlineScript(html: string): string {
  const script = new DOMParser()
    .parseFromString(html, "text/html")
    .querySelector("script")?.textContent;
  if (!script) throw new Error("inline script missing");
  return script;
}

it("guard script forwards only trusted, unhandled, non-editable Escape keys", async () => {
  const script = firstInlineScript(shell);
  const preview = { srcdoc: "", contentWindow: { postMessage: vi.fn() } };
  const shellParent = { postMessage: vi.fn() };
  let shellListener: ((event: { source: unknown; data: unknown }) => void) | undefined;
  new Function("addEventListener", "parent", "window", "document", script)(
    (_type: string, handler: typeof shellListener) => {
      shellListener = handler;
    },
    shellParent,
    {},
    { getElementById: () => preview },
  );
  shellListener?.({ source: shellParent, data: "<p>Artifact</p>" });
  const guardCode = firstInlineScript(preview.srcdoc);
  const key = /key = "([^"]+)"/.exec(guardCode)?.[1];

  const posted: Array<{ type?: string; key?: string }> = [];
  const guardParent = {
    postMessage: (message: { type?: string; key?: string }) => posted.push(message),
  };
  const messageListeners: Array<(event: unknown) => void> = [];
  const captureListeners: Array<(event: unknown) => void> = [];
  const bubbleListeners: Array<(event: unknown) => void> = [];
  const doc = document.implementation.createHTMLDocument("artifact");
  const fakeScript = doc.createElement("script");
  doc.body.append(fakeScript);
  Object.defineProperty(doc, "currentScript", { value: fakeScript, configurable: true });
  class FakeEvent {
    readonly isTrusted: boolean;
    _defaultPrevented: boolean;
    readonly _target: Element | null;
    readonly _path: EventTarget[] | undefined;
    constructor(init: {
      isTrusted: boolean;
      defaultPrevented: boolean;
      target: Element | null;
      path?: EventTarget[];
    }) {
      this.isTrusted = init.isTrusted;
      this._defaultPrevented = init.defaultPrevented;
      this._target = init.target;
      this._path = init.path;
    }
    preventDefault() {
      this._defaultPrevented = true;
    }
    composedPath() {
      return this._path ?? (this._target ? [this._target] : []);
    }
  }
  Object.defineProperties(FakeEvent.prototype, {
    defaultPrevented: {
      get() {
        return this._defaultPrevented;
      },
    },
    target: {
      get() {
        return this._target;
      },
    },
  });
  class FakeKeyboardEvent extends FakeEvent {
    readonly _repeat: boolean;
    readonly _key: string;
    readonly _isComposing: boolean;
    readonly _keyCode: number;
    constructor(init: {
      isTrusted?: boolean;
      defaultPrevented?: boolean;
      target?: Element | null;
      path?: EventTarget[];
      repeat?: boolean;
      key?: string;
      isComposing?: boolean;
      keyCode?: number;
    }) {
      super({
        isTrusted: init.isTrusted ?? true,
        defaultPrevented: init.defaultPrevented ?? false,
        target: init.target ?? null,
        path: init.path,
      });
      this._repeat = init.repeat ?? false;
      this._key = init.key ?? "Escape";
      this._isComposing = init.isComposing ?? false;
      this._keyCode = init.keyCode ?? 27;
    }
  }
  Object.defineProperties(FakeKeyboardEvent.prototype, {
    repeat: {
      get() {
        return this._repeat;
      },
    },
    key: {
      get() {
        return this._key;
      },
    },
    isComposing: {
      get() {
        return this._isComposing;
      },
    },
    keyCode: {
      get() {
        return this._keyCode;
      },
    },
  });
  let popoverOpen = false;
  const nativeQuerySelector = Document.prototype.querySelector;
  const querySpy = vi.spyOn(Document.prototype, "querySelector").mockImplementation(function (
    this: Document,
    selector: string,
  ) {
    if (selector === ":popover-open") {
      return popoverOpen ? doc.createElement("div") : null;
    }
    return nativeQuerySelector.call(this, selector);
  });
  try {
    const tasks: Array<() => void> = [];
    const fakeWindow = {};
    new Function(
      "window",
      "parent",
      "document",
      "addEventListener",
      "Event",
      "KeyboardEvent",
      "setTimeout",
      "getComputedStyle",
      guardCode,
    )(
      fakeWindow,
      guardParent,
      doc,
      (type: string, handler: (event: unknown) => void, capture?: boolean) => {
        if (type === "keydown") {
          (capture ? captureListeners : bubbleListeners).push(handler);
        } else if (type === "message") messageListeners.push(handler);
      },
      FakeEvent,
      FakeKeyboardEvent,
      function (this: unknown, fn: () => void) {
        expect(this).toBe(fakeWindow);
        tasks.push(fn);
        return tasks.length;
      },
      function (this: unknown, el: Element) {
        expect(this).toBe(fakeWindow);
        // `doc` is created with createHTMLDocument (no browsing context), so jsdom 31's
        // window.getComputedStyle returns an empty declaration; inline styles reflect what this test sets.
        return (el as HTMLElement).style;
      },
    );
    expect(captureListeners).toHaveLength(1);
    expect(bubbleListeners).toHaveLength(1);

    const escapePosts = () => posted.filter((message) => message.type === "rakazo-page:escape");
    const fire = async (
      init: {
        trusted?: boolean;
        prevent?: boolean;
        preventAfterBubble?: boolean;
        onPageBubble?: () => void;
        target?: Element;
        path?: EventTarget[];
        repeat?: boolean;
        key?: string;
        isComposing?: boolean;
        keyCode?: number;
      } = {},
    ) => {
      const event = new FakeKeyboardEvent({
        isTrusted: init.trusted !== false,
        defaultPrevented: Boolean(init.prevent),
        target: init.target ?? null,
        path: init.path,
        repeat: init.repeat,
        key: init.key,
        isComposing: init.isComposing,
        keyCode: init.keyCode,
      });
      // Browser-dispatched native events run a microtask checkpoint after every listener callback;
      // flushing microtasks between listeners verifies macrotask deferral stays intact across phases.
      captureListeners[0]!(event);
      await Promise.resolve();
      init.onPageBubble?.();
      await Promise.resolve();
      bubbleListeners[0]!(event);
      await Promise.resolve();
      if (init.preventAfterBubble) event.preventDefault();
      await Promise.resolve();
      while (tasks.length > 0) tasks.shift()!();
    };

    // Untrusted, repeat, prevented (before or after the guard's bubble listener), composing,
    // editable target, and open overlays are skipped.
    await fire({ trusted: false });
    await fire({ repeat: true });
    await fire({ prevent: true });
    await fire({ preventAfterBubble: true });
    await fire({ isComposing: true });
    await fire({ keyCode: 229 });
    await fire({ key: "Enter" });
    await fire({ target: doc.createElement("input") });
    const editable = doc.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const editableChild = doc.createElement("span");
    editable.append(editableChild);
    await fire({ target: editableChild });

    const openDialog = doc.createElement("dialog");
    openDialog.setAttribute("open", "");
    doc.body.append(openDialog);
    await fire({ target: doc.body });
    openDialog.remove();

    // Even if a page's own listener closes its menu before bubbling without preventDefault,
    // the capture-phase snapshot still absorbs that Escape.
    const openMenu = doc.createElement("div");
    openMenu.setAttribute("role", "menu");
    doc.body.append(openMenu);
    await fire({ target: doc.body, onPageBubble: () => openMenu.remove() });

    popoverOpen = true;
    await fire({ target: doc.body });
    popoverOpen = false;

    Object.defineProperty(doc, "pointerLockElement", { value: doc.body, configurable: true });
    await fire({ target: doc.body });
    Reflect.deleteProperty(doc, "pointerLockElement");

    // Controls and overlays inside an open shadow root are detected via composedPath.
    const shadowHost = doc.createElement("div");
    doc.body.append(shadowHost);
    const shadowRoot = shadowHost.attachShadow({ mode: "open" });
    const shadowInput = doc.createElement("input");
    shadowRoot.append(shadowInput);
    await fire({ target: shadowHost, path: [shadowInput, shadowRoot, shadowHost, doc.body] });

    const shadowMenu = doc.createElement("div");
    shadowMenu.setAttribute("role", "menu");
    const shadowMenuItem = doc.createElement("button");
    shadowMenu.append(shadowMenuItem);
    shadowRoot.append(shadowMenu);
    await fire({
      target: shadowHost,
      path: [shadowMenuItem, shadowMenu, shadowRoot, shadowHost, doc.body],
    });
    expect(escapePosts()).toEqual([]);

    // The app frees a captured pointer through the shell; nothing else can.
    const exitPointerLock = vi.fn();
    Object.defineProperty(doc, "exitPointerLock", { value: exitPointerLock });
    shellListener?.({ source: shellParent, data: { type: "rakazo-page:release-pointer" } });
    const release = preview.contentWindow.postMessage.mock.lastCall?.[0];
    for (const listener of messageListeners) listener({ source: {}, data: release });
    expect(exitPointerLock).not.toHaveBeenCalled();
    for (const listener of messageListeners) listener({ source: guardParent, data: release });
    expect(exitPointerLock).toHaveBeenCalledOnce();

    // Attribute-hidden and CSS-hidden ARIA dialogs/menus do not block Escape.
    const hiddenMenu = doc.createElement("div");
    hiddenMenu.setAttribute("role", "menu");
    hiddenMenu.setAttribute("hidden", "");
    doc.body.append(hiddenMenu);
    const cssHiddenDialog = doc.createElement("div");
    cssHiddenDialog.setAttribute("role", "dialog");
    cssHiddenDialog.style.display = "none";
    doc.body.append(cssHiddenDialog);
    await fire({ target: doc.body });
    expect(escapePosts()).toEqual([{ type: "rakazo-page:escape", key }]);
  } finally {
    querySpy.mockRestore();
  }
});

it("lets the shell load the nested srcdoc preview and rejects http(s) navigations", () => {
  const policy = shellContentSecurityPolicy(shell);
  const sources = operativeFrameSources(policy);

  expect(policy).toContain("child-src 'none'");
  expect(frameSourceAllows(sources, "about:srcdoc")).toBe(true);
  expect(frameSourceAllows(sources, "https://example.invalid/nav")).toBe(false);
  expect(frameSourceAllows(sources, "http://example.invalid/nav")).toBe(false);
});

function shellContentSecurityPolicy(html: string): string {
  const match = html.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/);
  if (!match?.[1]) throw new Error("shell CSP missing");
  return match[1];
}

function directiveSources(policy: string, name: string): string[] | undefined {
  for (const part of policy.split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens[0] !== name) continue;
    return tokens.slice(1);
  }
  return undefined;
}

function operativeFrameSources(policy: string): string[] {
  return (
    directiveSources(policy, "frame-src") ??
    directiveSources(policy, "child-src") ??
    directiveSources(policy, "default-src") ?? ["'none'"]
  );
}

function frameSourceAllows(sources: string[], rawUrl: string): boolean {
  if (sources.length === 0 || sources.includes("'none'")) return false;
  const url = new URL(rawUrl);
  return sources.some((source) => sourceAllows(source, url));
}

function sourceAllows(source: string, url: URL): boolean {
  if (source === "*") {
    return (
      url.protocol === "http:" ||
      url.protocol === "https:" ||
      url.protocol === "ws:" ||
      url.protocol === "wss:"
    );
  }
  if (source.startsWith("'")) return false;
  if (/^[a-z][a-z0-9+.-]*:$/i.test(source)) return url.protocol === source;
  if (source.startsWith("http://") || source.startsWith("https://")) {
    const allowed = new URL(source);
    return url.protocol === allowed.protocol && url.hostname === allowed.hostname;
  }
  return false;
}
