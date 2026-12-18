import { describe, expect, it } from "vitest";
import { createPageAppApi, readPageAppView } from "./page-app-api.js";

const at = "2026-11-02T10:00:00.000Z";
const page = {
  id: "page-1",
  title: "Plan",
  botId: null,
  groupId: null,
  visibility: "private",
  currentVersion: 1,
  pinned: false,
  icon: null,
  iconColor: null,
  createdAt: at,
  updatedAt: at,
  version: 1,
  code: "",
  images: {},
  abilities: [],
  owner: { name: "Ana", image: null },
  shareUrl: null,
};

describe("readPageAppView", () => {
  it("reads a page from a server that sends no chat updates setting as posting updates", () => {
    expect(readPageAppView({ appId: "app-1", approved: [], page }).page.chatUpdates).toBe(true);
  });

  it("keeps a muted page muted", () => {
    const view = readPageAppView({
      appId: "app-1",
      approved: [],
      page: { ...page, chatUpdates: false },
    });
    expect(view.page.chatUpdates).toBe(false);
  });
});

describe("createPageAppApi.followSource", () => {
  it("skips malformed SSE data lines instead of aborting the stream", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: {malformed\n"));
        controller.enqueue(encoder.encode('data: {"type":"tick","everySeconds":30}\n'));
        controller.close();
      },
    });
    const api = createPageAppApi(
      "https://rakazo.example.test",
      "token-1",
      async () => new Response(stream, { status: 200 }),
    );
    const ticks: unknown[] = [];
    for await (const tick of api.followSource("src-1", 1, new AbortController().signal)) {
      ticks.push(tick);
    }
    expect(ticks).toEqual([{ type: "tick", everySeconds: 30 }]);
  });
});
