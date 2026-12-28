import { secureHttpOrigin } from "@rakazo/contracts/network-host";
import * as z from "zod";
import { startDesktopLocale } from "../i18n.js";
import { createMiniChat } from "./controller.js";
import { anchor } from "./protocol.js";

const id = z.string().min(1).max(256);
const start = z.strictObject({
  type: z.literal("start"),
  origin: z.string().refine((value) => secureHttpOrigin(value) === value),
  spaceId: id,
  userId: id,
  token: z.string().regex(/^[!-~]+$/),
  locale: z.string().max(35).optional(),
  previews: z.boolean().default(false),
});
const refresh = z.strictObject({ type: z.literal("refresh") });
const placement = z.object({ type: z.enum(["anchor", "toggle"]), session: id, anchor });
type Options = Parameters<typeof createMiniChat>[0];
type Event = { type: "ready" | "failed" } | { type: "open"; botId: string };

// The parent owns one authenticated Space per pipe. Rotation always requires a new process.
export function nativeMenuChat(
  panel: Options["start"],
  send: (event: Event) => void,
  fetch: Options["fetch"],
) {
  let chat: ReturnType<typeof createMiniChat> | undefined;
  let closed = false;
  let pending = "";
  function close() {
    closed = true;
    chat?.dispose();
    pending = "";
  }
  function fail() {
    if (closed) return;
    close();
    send({ type: "failed" });
  }
  function receive(input: unknown) {
    if (chat) {
      if (!refresh.safeParse(input).success) return fail();
      chat.refresh();
      return;
    }
    const parsed = start.safeParse(input);
    if (!parsed.success) return fail();
    const { origin, spaceId, userId, token, locale, previews } = parsed.data;
    startDesktopLocale(locale ?? null, Intl.DateTimeFormat().resolvedOptions().locale);
    let position: z.infer<typeof anchor> | undefined;
    chat = createMiniChat({
      origin,
      spaceId,
      expectedUserId: userId,
      async fetch(address, init) {
        if (closed || new URL(address).origin !== origin) throw new Error("Inactive menu bar chat");
        const headers = new Headers(init.headers);
        headers.set("authorization", `Bearer ${token}`);
        headers.set("origin", "rakazo://");
        const response = await fetch(address, {
          ...init,
          headers,
          redirect: "error",
          credentials: "omit",
        });
        if (response.status === 401 || response.status === 426) fail();
        return response;
      },
      anchor: () => position,
      reveal: (botId) => send({ type: "open", botId }),
      previewSource: () => (previews ? "background" : undefined),
      coverTray: () => {},
      changed() {
        if (chat?.ready) send({ type: "ready" });
      },
      failed: fail,
      start(receive, onFailure) {
        let session: string | undefined;
        const pipe = panel((value) => {
          const event = placement.safeParse(value);
          if (!event.success) return receive(value);
          if (event.data.session !== session || closed) return;
          position = event.data.anchor;
          if (event.data.type === "toggle") chat?.toggle();
        }, onFailure);
        return {
          write(packet) {
            session = packet.session;
            return pipe.write(packet);
          },
          stop() {
            session = undefined;
            position = undefined;
            pipe.stop();
          },
        };
      },
    });
  }
  return {
    close,
    push(chunk: string) {
      if (closed) return;
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      try {
        for (const line of lines) {
          if (closed) return;
          if (line.length > 16384) return fail();
          receive(JSON.parse(line));
        }
        if (pending.length > 16384) fail();
      } catch {
        fail();
      }
    },
  };
}
