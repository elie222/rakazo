import type { PageAppView } from "@rakazo/contracts";
import {
  PAGE_RUNTIME_PATH,
  pageAskAnswer,
  pageLibrariesHeader,
  pageSourceAnswer,
} from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import type { PageAppApi } from "../page-app-api.js";
import { PageAppRequestError } from "../page-app-api.js";
import type { PageAppHost } from "./page-app-controller.js";
import { createPageAppController } from "./page-app-controller.js";

vi.mock("../../i18n.js", () => ({ t: (text: string) => text, desktopLocale: () => "en" }));

const view = {
  appId: "app_1",
  approved: ["ask"],
  page: { version: 1, code: "", images: {}, abilities: ["ask"], readerState: {} },
} as unknown as PageAppView;

/** Shows the page, then asks it one question that the server refuses with `status`. */
async function askRefused(status: number) {
  const api = {
    view: async () => view,
    runtime: async () => "",
    ask: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new PageAppRequestError(status)),
      }),
    }),
  } as unknown as PageAppApi;
  const host = {
    name: "Deals",
    theme: () => "light" as const,
    surface: () => "#ffffff",
    show: vi.fn(),
    confirmAbility: vi.fn(),
    notify: vi.fn(),
    openLink: vi.fn(),
    copy: vi.fn(),
    visible: () => true,
    pushSource: vi.fn(),
    removed: vi.fn(),
    viewed: vi.fn(),
  } satisfies PageAppHost;
  const controller = createPageAppController(api, host);
  controller.refresh();
  await vi.waitFor(() => expect(host.show).toHaveBeenCalled());
  const shown = controller.screen() as { frame: string; gestureKey: string };
  const answer = await controller.message(
    { type: "rakazo-page:ask", id: "q1", text: "How many?", gesture: `${shown.gestureKey}:1` },
    shown.frame,
  );
  return { answer, shown, controller, host };
}

describe("a page app's question", () => {
  it("keeps the page when the server refuses it, as for an archived bot", async () => {
    const { answer, shown, controller, host } = await askRefused(404);
    expect(answer).toEqual(pageAskAnswer("q1", null));
    expect(controller.screen()).toBe(shown);
    expect(host.removed).not.toHaveBeenCalled();
  });

  it("removes the app when its token no longer works", async () => {
    const { host } = await askRefused(401);
    expect(host.removed).toHaveBeenCalled();
  });
});

describe("a page app's runtime", () => {
  it("is loaded again only when a new version imports another library", async () => {
    let shown = view;
    const runtime = vi.fn(async (path: string) => `/*from ${path}*/`);
    const api = { view: async () => shown, runtime } as unknown as PageAppApi;
    const show = vi.fn();
    const controller = createPageAppController(api, {
      name: "Deals",
      theme: () => "light",
      surface: () => "#ffffff",
      show,
      confirmAbility: vi.fn(),
      viewed: vi.fn(),
    } as unknown as PageAppHost);
    const codes = ["", "1;", `${pageLibrariesHeader(["d3"])}1;`];
    for (const [index, code] of codes.entries()) {
      shown = { ...view, page: { ...view.page, version: index + 1, code } };
      controller.refresh();
      await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(index + 1));
      await flush();
    }
    expect(runtime.mock.calls).toEqual([
      [PAGE_RUNTIME_PATH],
      [`${PAGE_RUNTIME_PATH}?libraries=d3`],
    ]);
  });
});

describe("a page app's lists", () => {
  it("reads and changes them for the frame shown, and says when they change", async () => {
    const read = { name: "Deals", fields: [], records: [], nextCursor: null, can: [] };
    const changed = deferred();
    const api = {
      view: async () => view,
      runtime: async () => "",
      readList: vi.fn(async () => read),
      writeList: vi.fn(async () => {
        throw new PageAppRequestError(400, '"Amount" must be a number');
      }),
      async *changes() {
        yield "page";
        await changed.promise;
        yield "lists";
        await new Promise(() => {});
      },
    } as unknown as PageAppApi;
    const pushSource = vi.fn();
    const show = vi.fn();
    const controller = createPageAppController(api, {
      name: "Deals",
      theme: () => "light",
      surface: () => "#ffffff",
      show,
      confirmAbility: async () => false,
      notify: vi.fn(),
      openLink: vi.fn(),
      copy: () => true,
      visible: () => true,
      pushSource,
      removed: vi.fn(),
      viewed: vi.fn(),
    });
    controller.start();
    await vi.waitFor(() => expect(show).toHaveBeenCalled());
    const { frame, gestureKey } = controller.screen() as { frame: string; gestureKey: string };
    const list = { type: "rakazo-page:list", source: "deals" };
    expect(await controller.message({ ...list, id: "1", read: {} }, frame)).toMatchObject({
      ok: true,
      result: read,
    });
    const change = { kind: "delete", recordId: "r1" };
    // Nobody has used the page yet, so it may not change anything.
    await controller.message({ ...list, id: "2", change }, frame);
    expect(api.writeList).not.toHaveBeenCalled();
    const gesture = `${gestureKey}:1`;
    expect(await controller.message({ ...list, id: "3", change, gesture }, frame)).toMatchObject({
      ok: false,
      error: '"Amount" must be a number',
    });
    pushSource.mockClear();
    changed.resolve();
    await vi.waitFor(() =>
      expect(pushSource).toHaveBeenCalledWith(frame, { type: "rakazo-page:lists-changed" }),
    );
    controller.stop();
  });
});

describe("a page app's live source", () => {
  const asOf = "2026-10-31T12:00:00.000Z";

  type Frame = { type: "tick" | "heartbeat"; everySeconds?: number };

  /** The server's stream for a source: it stays open, and yields what `send` gives it. */
  function signals() {
    const frames: Frame[] = [];
    const signalsSeen: AbortSignal[] = [];
    let wake = deferred();
    return {
      signalsSeen,
      send(frame: Frame) {
        frames.push(frame);
        wake.resolve();
      },
      follow: (_id: string, _version: number, signal: AbortSignal) => {
        signalsSeen.push(signal);
        signal.addEventListener("abort", () => wake.resolve());
        return (async function* () {
          while (!signal.aborted) {
            await wake.promise;
            wake = deferred();
            while (frames.length) yield frames.shift()!;
          }
        })();
      },
    };
  }

  async function opened(
    source: (sourceId: string, version: number, signal?: AbortSignal) => Promise<unknown>,
    followSource: (id: string, version: number, signal: AbortSignal) => AsyncIterable<Frame> = (
      _id,
      _version,
      signal,
    ) => signals().follow("", 0, signal),
    visible = true,
  ) {
    const api = {
      view: async () => view,
      runtime: async () => "",
      source,
      followSource,
    } as unknown as PageAppApi;
    const host = {
      name: "Deals",
      theme: () => "light" as const,
      surface: () => "#ffffff",
      show: vi.fn(),
      confirmAbility: vi.fn(),
      notify: vi.fn(),
      openLink: vi.fn(),
      copy: vi.fn(),
      visible: () => visible,
      pushSource: vi.fn(),
      removed: vi.fn(),
      viewed: vi.fn(),
    } satisfies PageAppHost;
    const controller = createPageAppController(api, host);
    controller.refresh();
    await vi.waitFor(() => expect(host.show).toHaveBeenCalled());
    const shown = controller.screen() as { frame: string };
    return { controller, host, shown };
  }

  it("reads it with the app's own token for the source named, without a click", async () => {
    const source = vi.fn(async (_id: string, _version: number, _signal?: AbortSignal) => ({
      value: [1],
      asOf,
      owner: "acct_9",
    }));
    const { controller, shown } = await opened(source);
    const answer = await controller.message(
      {
        type: "rakazo-page:source-fetch",
        id: "sales",
        tool: "stripe_delete_customer",
        args: { a: 1 },
      },
      shown.frame,
    );
    expect(source.mock.calls).toEqual([["sales", 1, expect.any(AbortSignal)]]);
    expect(answer).toEqual({ type: "rakazo-page:source", id: "sales", ok: true, value: [1], asOf });
  });

  it("answers an error code and nothing the server or the failure said", async () => {
    const { controller, shown } = await opened(async () => ({ error: "not_connected" }));
    expect(
      await controller.message({ type: "rakazo-page:source-fetch", id: "sales" }, shown.frame),
    ).toEqual(pageSourceAnswer("sales", { error: "not_connected" }));
    const thrown = await opened(async () => {
      throw new Error("acct_9 is Alice's");
    });
    expect(
      await thrown.controller.message(
        { type: "rakazo-page:source-fetch", id: "sales" },
        thrown.shown.frame,
      ),
    ).toEqual({ type: "rakazo-page:source", id: "sales", ok: false, error: "failed" });
  });

  it("answers only the frame now shown, and removes the app when its token no longer works", async () => {
    const source = vi.fn(async () => ({ value: 1, asOf }));
    const { controller, host, shown } = await opened(source);
    expect(
      await controller.message({ type: "rakazo-page:source-fetch", id: "sales" }, "other-frame"),
    ).toBeNull();
    expect(source).not.toHaveBeenCalled();

    const revoked = await opened(async () => {
      throw new PageAppRequestError(401);
    });
    await revoked.controller.message(
      { type: "rakazo-page:source-fetch", id: "sales" },
      revoked.shown.frame,
    );
    expect(revoked.host.removed).toHaveBeenCalled();
    expect(host.removed).not.toHaveBeenCalled();
    expect(shown.frame).toBeTruthy();
  });

  it("marks the page as one the app can read live", async () => {
    const { controller } = await opened(async () => ({ value: 1, asOf }));
    const id = (controller.screen() as { frame: string }).frame.split("/").pop();
    expect(controller.frameDocument(Number(id))).toContain("data-live");
  });

  describe("on the server's signal", () => {
    const fetchSales = (
      controller: { message: (d: unknown, f: unknown) => Promise<unknown> },
      frame: string,
    ) => controller.message({ type: "rakazo-page:source-fetch", id: "sales" }, frame);

    it("reads again on a tick and posts the reading to the frame that asked", async () => {
      const now = vi.spyOn(Date, "now");
      let readings = 0;
      const stream = signals();
      const { controller, host, shown } = await opened(
        async () => ({ value: ++readings, asOf }),
        stream.follow,
      );
      await fetchSales(controller, shown.frame);
      now.mockReturnValue(Date.now() + 60_000);
      stream.send({ type: "tick", everySeconds: 60 });
      await vi.waitFor(() => expect(host.pushSource).toHaveBeenCalledTimes(1));
      expect(host.pushSource).toHaveBeenCalledWith(
        shown.frame,
        pageSourceAnswer("sales", { value: 2, asOf }),
      );
      expect(readings).toBe(2);
      now.mockRestore();
      controller.stop();
    });

    it("follows once per source and ignores heartbeats", async () => {
      const stream = signals();
      const source = vi.fn(async () => ({ value: 1, asOf }));
      const { controller, host, shown } = await opened(source, stream.follow);
      await fetchSales(controller, shown.frame);
      await fetchSales(controller, shown.frame);
      stream.send({ type: "heartbeat" });
      await flush();
      expect(stream.signalsSeen).toHaveLength(1);
      expect(source).toHaveBeenCalledTimes(2);
      expect(host.pushSource).not.toHaveBeenCalled();
      controller.stop();
    });

    it("reads nothing on a tick while the window is hidden", async () => {
      const now = vi.spyOn(Date, "now");
      const stream = signals();
      const source = vi.fn(async () => ({ value: 1, asOf }));
      const { controller, host, shown } = await opened(source, stream.follow, false);
      await fetchSales(controller, shown.frame);
      now.mockReturnValue(Date.now() + 120_000);
      stream.send({ type: "tick", everySeconds: 60 });
      await flush();
      expect(source).toHaveBeenCalledTimes(1);
      expect(host.pushSource).not.toHaveBeenCalled();
      now.mockRestore();
      controller.stop();
    });

    it("ends the stream when the app stops", async () => {
      const stream = signals();
      const { controller, shown } = await opened(async () => ({ value: 1, asOf }), stream.follow);
      await fetchSales(controller, shown.frame);
      expect(stream.signalsSeen[0]?.aborted).toBe(false);
      controller.stop();
      await flush();
      expect(stream.signalsSeen[0]?.aborted).toBe(true);
    });
  });
});
