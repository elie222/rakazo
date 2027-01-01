import { once } from "node:events";
import type { DesktopAccess } from "@clusterbase/sdk";
import type { ComputerInput } from "@rakazo/adapter-kit";
import { abortableDelay, cancelResponseBody, deadlineSignal } from "@rakazo/core";
import type { RfbClient } from "rfb2";
import { connect, encodings, Framebuffer, keysymFromChar, keysyms } from "rfb2";
import WebSocket, { createWebSocketStream } from "ws";
import { computerObservation } from "../../../computers/screens/computer-support.js";
import { providerHttp } from "../../../network/provider-http.js";

export async function viewer(grant: DesktopAccess, signal: AbortSignal) {
  const url = new URL("/vnc.html?autoconnect=true&resize=scale", grant.endpoint);
  url.protocol = "https:";
  const headers = { authorization: `Bearer ${grant.token}` };
  for (;;) {
    const page = await providerHttp({
      url: url.href,
      headers,
      signal,
      allowStatuses: [418, 502, 503],
    });
    cancelResponseBody(page);
    if (page.status === 200)
      return { url: url.href, headers, mimeType: "text/html", async close() {} };
    if (page.ok) throw new Error(`Desktop viewer returned HTTP ${page.status}`);
    await abortableDelay(500, signal);
  }
}

export async function withScreen<T>(
  grant: DesktopAccess,
  caller: AbortSignal,
  use: (screen: RfbClient) => Promise<T>,
) {
  const signal = deadlineSignal(30_000, caller);
  await viewer(grant, signal);
  const ws = new WebSocket(new URL("/websockify", grant.endpoint), "binary", {
    headers: { authorization: `Bearer ${grant.token}` },
    handshakeTimeout: 5000,
    signal,
  });
  const abort = () => ws.terminate();
  signal.addEventListener("abort", abort, { once: true });
  try {
    await once(ws, "open", { signal });
    const screen = await connect({
      stream: createWebSocketStream(ws),
      initialUpdate: false,
      encodings: [encodings.raw],
      signal,
    });
    try {
      return await Promise.race([
        use(screen),
        once(screen, "error", { signal }).then(([error]): never => {
          throw error;
        }),
      ]);
    } finally {
      await screen.close();
    }
  } finally {
    signal.removeEventListener("abort", abort);
    ws.terminate();
  }
}

async function refresh(screen: RfbClient) {
  const update = screen.nextUpdate();
  screen.requestUpdate(false);
  await update;
}

export async function observeScreen(screen: RfbClient) {
  const frame = Framebuffer.attach(screen);
  await refresh(screen);
  const { width, height } = frame;
  const { default: sharp } = await import("sharp");
  const image = await sharp(frame.toRgba(), { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
  return computerObservation(image, { width, height, mimeType: "image/png" });
}

function keysym(name: string) {
  if ([...name].length === 1) return keysymFromChar(name);
  const aliases: Record<string, string> = {
    Enter: "Return",
    Backspace: "BackSpace",
    Ctrl: "ControlLeft",
    Control: "ControlLeft",
    Alt: "AltLeft",
    Shift: "ShiftLeft",
    Meta: "SuperLeft",
  };
  const key = aliases[name] ?? name;
  if (!Object.hasOwn(keysyms, key)) throw new Error(`Unsupported desktop key: ${name}`);
  return keysyms[key as keyof typeof keysyms];
}

export async function inputScreen(screen: RfbClient, input: ComputerInput) {
  if (input.kind === "key") {
    const keys = [...(input.modifiers ?? []), input.key].map(keysym);
    for (const key of keys) screen.keyEvent(key, true);
    for (const key of keys.reverse()) screen.keyEvent(key, false);
  } else if (input.kind === "pointer") {
    if (input.type !== "move" && input.type !== "click")
      throw new Error("Press-and-hold requires a persistent input session");
    const { x, y } = input;
    if (input.type === "click") screen.pointerEvent(x, y, input.button === "right" ? 4 : 1);
    screen.pointerEvent(x, y, 0);
  } else {
    screen.updateClipboard(input.text);
  }
  await refresh(screen);
}
