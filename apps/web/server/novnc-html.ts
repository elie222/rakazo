import type { IncomingHttpHeaders } from "node:http";
import type { Readable } from "node:stream";

export const MAX_NOVNC_HTML_BYTES = 1024 * 1024;

const NOVNC_PAGES = new Set(["vnc.html", "vnc_lite.html", "embed.html"]);

/** Browser-extension script URLs. Their errors must not replace the screen. */
export const NOVNC_EXTENSION_ERROR = /^[a-z-]+-extension:/;

export function isNovncExtensionError(filename: string) {
  return NOVNC_EXTENSION_ERROR.test(filename);
}

/** Whether an upstream path is a noVNC page, whichever provider serves it. */
export function isNovncPage(path: string) {
  const { pathname } = new URL(path, "http://upstream.invalid");
  return NOVNC_PAGES.has(pathname.slice(pathname.lastIndexOf("/") + 1));
}

/**
 * The proxy sandboxes screen documents without same-origin, so noVNC's settings reads from
 * localStorage throw. Only uncompressed HTML for a noVNC page is rewritten.
 */
export function shouldInjectNovncStorageShim(headers: IncomingHttpHeaders, path: string) {
  if (!isNovncPage(path)) return false;
  const encoding = String(headers["content-encoding"] ?? "")
    .trim()
    .toLowerCase();
  if (encoding && encoding !== "identity") return false;
  const contentType = String(headers["content-type"] ?? "").toLowerCase();
  return contentType.includes("text/html") || contentType.includes("application/xhtml+xml");
}

/**
 * Request a noVNC page in full and uncompressed. Without validators the upstream cannot answer
 * 304, which would let a browser keep a copy cached before the shim existed.
 */
export function novncPageRequestHeaders<T extends Record<string, unknown>>(headers: T) {
  const {
    "if-modified-since": _since,
    "if-none-match": _match,
    ...rest
  } = headers as Record<string, unknown>;
  return { ...rest, "accept-encoding": "identity" } as Omit<
    T,
    "if-modified-since" | "if-none-match"
  > & {
    "accept-encoding": string;
  };
}

/**
 * Headers for a rewritten noVNC page. Capability URLs are reused while their seal is valid, so a
 * cached page would outlive a proxy change; the rewritten page is never stored. A CDN in front of
 * the web service must not rewrite it either: script injection, minification and script loaders
 * break noVNC's module scripts, and `no-transform` is the signal CDNs honour.
 */
export function rewrittenNovncHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const {
    "content-length": _length,
    etag: _etag,
    "last-modified": _modified,
    expires: _expires,
    ...rest
  } = headers;
  return { ...rest, "cache-control": "no-store, no-transform" };
}

/**
 * Replace both storages, keep browser extensions from taking the page down, and report the
 * screen's state to the app. Extension content scripts run inside the sandboxed document too;
 * one reading storage throws a SecurityError that noVNC's global error handler would otherwise
 * show in place of the screen. The app cannot see into the frame, so the page posts "loading" as
 * soon as it runs and then follows noVNC's connection classes (which Rakazo's own embed page
 * sets as well) and its status bar.
 */
export function injectNovncStorageShim(
  html: string,
  { viewOnly = false }: { viewOnly?: boolean } = {},
) {
  // The app shows the screen's state itself, and noVNC's status bar names the provider's host.
  // Its side panel only has controls to offer while the user has control.
  const chrome = `<style>#noVNC_status{display:none!important}${
    viewOnly ? "#noVNC_control_bar_anchor{display:none!important}" : ""
  }</style>`;
  const shim = `${chrome}<script>
(() => {
  const memoryStorage = () => {
    const items = new Map();
    return {
      getItem(key) { return items.has(String(key)) ? items.get(String(key)) : null; },
      setItem(key, value) { items.set(String(key), String(value)); },
      removeItem(key) { items.delete(String(key)); },
      clear() { items.clear(); },
    };
  };
  for (const name of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(window, name, { configurable: true, value: memoryStorage() });
  }
  window.addEventListener("error", (event) => {
    if (/${NOVNC_EXTENSION_ERROR.source}/.test(String(event.filename))) event.stopImmediatePropagation();
  }, true);
  // noVNC probes WebCodecs H.264 support while its modules evaluate. On some Android devices
  // VideoDecoder.flush() never returns, so the page never starts. Screens never use H.264.
  try { delete window.VideoDecoder; } catch {}
  // The app cannot look into this sandboxed frame, so tell it how the screen is doing.
  const report = (rakazoScreen, detail) => {
    try {
      window.parent.postMessage(detail ? { rakazoScreen, detail } : { rakazoScreen }, "*");
    } catch {}
    // The mobile app's WebView hears only the state word: no URL and none of the page's text.
    try {
      window.ReactNativeWebView?.postMessage(JSON.stringify({ rakazoScreen }));
    } catch {}
  };
  // The side panel's requests, on a driving page only (set further down).
  let panelMessage = () => false;
  // A reconnected screen takes the keyboard back when the app asks; nothing else is accepted.
  window.addEventListener("message", (event) => {
    if (panelMessage(event)) return;
    const data = event.data;
    if (
      event.source !== window.parent ||
      !data ||
      typeof data !== "object" ||
      Object.keys(data).length !== 1 ||
      data.rakazoScreenFocus !== true
    )
      return;
    const canvas = canvasOf();
    try {
      canvas?.focus();
    } catch {}
  });
  // The mobile app types through window.rakazoComputerKeyboard and treats its presence as "ready".
  // Rakazo's own embed page installs that bridge itself, in the same run that builds the canvas; a
  // stock noVNC page has none, so the app's keys would wait for it forever. This one hands keys to
  // noVNC's canvas, where its keyboard handler sends them. noVNC builds the canvas before it
  // connects and ignores keys until then, so on a page that sets noVNC's connection classes the
  // bridge waits for "connected"; on one that never does it waits for the canvas. It never
  // replaces a bridge the page defined.
  const canvasOf = () => document.querySelector("#screen canvas, #noVNC_container canvas, canvas");
  const KEYS = { Escape: "Escape", Tab: "Tab", Return: "Enter", Backspace: "Backspace", ArrowLeft: "ArrowLeft", ArrowUp: "ArrowUp", ArrowRight: "ArrowRight", ArrowDown: "ArrowDown" };
  const installKeys = (connected, classed) => {
    if (!connected && classed) return;
    if (${viewOnly} || window.__rakazoNativeKeys !== true || window.rakazoComputerKeyboard || !canvasOf()) return;
    const tap = (key, code, control) => {
      const canvas = canvasOf();
      if (!canvas) return;
      const send = (type, name, id) =>
        canvas.dispatchEvent(new window.KeyboardEvent(type, { key: name, code: id, bubbles: true, cancelable: true }));
      if (control) send("keydown", "Control", "ControlLeft");
      send("keydown", key, code);
      send("keyup", key, code);
      if (control) send("keyup", "Control", "ControlLeft");
    };
    const named = (name, control) => {
      const key = KEYS[name];
      if (key) tap(key, key, control);
    };
    window.rakazoComputerKeyboard = {
      run(command) {
        if (!command || typeof command !== "object") return;
        const control = command.control === true;
        if (command.type === "key") named(command.name, control);
        else if (command.type === "backspace") {
          const count = Number(command.count);
          if (Number.isInteger(count) && count > 0) for (let i = 0; i < Math.min(count, 500); i += 1) named("Backspace", false);
        } else if ((command.type === "text" || command.type === "char") && typeof command.text === "string") {
          let pending = control;
          for (const character of command.text) {
            if (character === "\\n" || character === "\\r") named("Return", pending);
            else tap(character, "", pending);
            pending = false;
          }
        }
      },
    };
  };
  // Side panel: the app sees no input inside this frame, so a driving page says when the person
  // used it (never what they typed), takes the panel's keys, and crops a still of the screen for a
  // comment. All of it stays off until the side panel itself says hello, so a page without the lab
  // posts and accepts nothing new. Only the app's own origin is heard and answered: Rakazo's proxy
  // serves this page there, and the sandbox makes location.origin opaque, so it is read from the
  // address. A watch-only page does none of this.
  if (!${viewOnly}) {
    const appOrigin = (() => {
      try {
        return new URL(window.location.href).origin;
      } catch {
        return "";
      }
    })();
    const toPanel = (message) => {
      try {
        window.parent.postMessage(message, appOrigin);
      } catch {}
    };
    let panelOn = false;
    let reported = 0;
    const used = (event) => {
      if (event.type === "pointermove" && !event.buttons) return;
      const now = Date.now();
      if (now - reported < 250) return;
      reported = now;
      toPanel({ rakazoScreenInput: true });
    };
    const press = (step) => {
      const canvas = canvasOf();
      if (!canvas || !step || typeof step !== "object" || typeof step.key !== "string") return;
      const mods = [["ctrl", "Control", "ControlLeft"], ["alt", "Alt", "AltLeft"], ["shift", "Shift", "ShiftLeft"]]
        .filter(([flag]) => step[flag] === true);
      const send = (type, key, code) =>
        canvas.dispatchEvent(new window.KeyboardEvent(type, {
          key, code, bubbles: true, cancelable: true,
          ctrlKey: step.ctrl === true, altKey: step.alt === true, shiftKey: step.shift === true,
        }));
      for (const [, key, code] of mods) send("keydown", key, code);
      send("keydown", step.key.slice(0, 20), typeof step.code === "string" ? step.code.slice(0, 20) : "");
      send("keyup", step.key.slice(0, 20), typeof step.code === "string" ? step.code.slice(0, 20) : "");
      for (const [, key, code] of mods.reverse()) send("keyup", key, code);
    };
    panelMessage = (event) => {
      const data = event.data;
      if (event.source !== window.parent || !appOrigin || event.origin !== appOrigin) return false;
      if (!data || typeof data !== "object") return false;
      if (data.rakazoScreenPanelHello === true) {
        if (!panelOn) {
          panelOn = true;
          for (const type of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"]) {
            window.addEventListener(type, used, { capture: true, passive: true });
          }
        }
        toPanel({ rakazoScreenPanel: true });
        return true;
      }
      if (!panelOn) return false;
      if (Array.isArray(data.rakazoScreenKeys)) {
        for (const step of data.rakazoScreenKeys.slice(0, 100)) {
          if (step && typeof step.text === "string") {
            for (const character of step.text.slice(0, 2048)) press({ key: character, code: "" });
          } else press(step);
        }
        return true;
      }
      const crop = data.rakazoScreenCapture;
      if (!crop || typeof crop !== "object" || typeof crop.id !== "string") return false;
      const reply = (image) => toPanel({ rakazoScreenCaptured: { id: crop.id.slice(0, 64), image } });
      const canvas = canvasOf();
      const part = (value) => (typeof value === "number" && value >= 0 && value <= 1 ? value : null);
      const [x, y, w, h] = [crop.x, crop.y, crop.width, crop.height].map(part);
      if (!canvas || x === null || y === null || !w || !h) {
        reply(null);
        return true;
      }
      try {
        const sx = Math.round(x * canvas.width), sy = Math.round(y * canvas.height);
        const sw = Math.max(1, Math.round(w * canvas.width)), sh = Math.max(1, Math.round(h * canvas.height));
        const scale = Math.min(1, 1600 / Math.max(sw, sh));
        const out = document.createElement("canvas");
        out.width = Math.max(1, Math.round(sw * scale));
        out.height = Math.max(1, Math.round(sh * scale));
        out.getContext("2d").drawImage(canvas, sx, sy, sw, sh, 0, 0, out.width, out.height);
        const image = out.toDataURL("image/jpeg", 0.85);
        reply(image.length <= 4 * 1024 * 1024 ? image : null);
      } catch {
        reply(null);
      }
      return true;
    };
  }
  let last = "";
  // Pages that never set noVNC's classes (older Rakazo embed images) still build their viewer
  // canvas, which is as far as they can be followed.
  let classed = false;
  const sync = () => {
    const root = document.documentElement;
    const status = document.getElementById("noVNC_status");
    const failure = root.getAttribute("data-rakazo-screen-error");
    const statusError =
      status && status.classList.contains("noVNC_open") && status.classList.contains("noVNC_status_error");
    const connecting =
      root.classList.contains("noVNC_connecting") || root.classList.contains("noVNC_reconnecting");
    const connected = root.classList.contains("noVNC_connected");
    if (connecting || connected) classed = true;
    installKeys(connected, classed);
    const state = connected
      ? "connected"
      : failure !== null || statusError
        ? "failed"
        : connecting
          ? "connecting"
          : classed
            ? last === "connected" || last === "connecting"
              ? "disconnected"
              : ""
            : document.querySelector("#screen canvas")
              ? "connecting"
              : "";
    if (!state || state === last) return;
    last = state;
    report(state, state === "failed" ? failure || String(status?.textContent || "") : undefined);
  };
  const observe = () => {
    sync();
    new MutationObserver(sync).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-rakazo-screen-error"],
      childList: true,
      subtree: true,
    });
  };
  report("loading");
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", observe);
  else observe();
})();
</script>`;
  return html.includes("<head>")
    ? html.replace("<head>", `<head>${shim}`)
    : html.replace(/<script\b/i, `${shim}<script`);
}

/** Read a noVNC document with a hard cap, and fail if the upstream ends without `end`. */
export function collectNovncHtml(incoming: Readable, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      incoming.destroy();
      reject(error);
    };
    incoming.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        fail(new Error(`noVNC document exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    });
    incoming.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    incoming.on("error", (error: unknown) => {
      fail(error instanceof Error ? error : new Error("noVNC upstream failed"));
    });
    incoming.on("aborted", () => {
      fail(new Error("noVNC upstream aborted"));
    });
    incoming.on("close", () => {
      if (!settled) fail(new Error("noVNC upstream closed"));
    });
  });
}
