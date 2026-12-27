import { deferred, flush } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { pendingVoiceConsent } from "../calls/voice-consent";
import { askPageBot, createPageSession, readPageSource } from "./pages";

const card = {
  id: "m1",
  blocks: [{ kind: "page" as const, pageId: "p1", version: 1, title: "Plan" }],
};

describe("page session", () => {
  it("replies to the open page's card unless the user picked a reply themselves", () => {
    const session = createPageSession();
    session.dock.set({ page: { id: "p1", title: "Plan" } });
    expect(session.send("bigger", [card])).toEqual({ text: "bigger", replyToMessageId: "m1" });
    expect(session.send("bigger", [card], "m0")).toEqual({ text: "bigger" });
    session.dock.set({ page: null });
    expect(session.send("bigger", [card])).toEqual({ text: "bigger" });
  });

  it("opens Share only on the page it was asked with, once", () => {
    const session = createPageSession();
    session.askShare("A");
    expect(session.takeShare("B")).toBe(false);
    expect(session.takeShare("A")).toBe(false);
    session.askShare("A");
    expect(session.takeShare("A")).toBe(true);
    // Back to the same page in history does not ask again.
    expect(session.takeShare("A")).toBe(false);
  });
});

describe("page replies", () => {
  it("hands a page's reply to the composer collapsed, only while a page is open", () => {
    const session = createPageSession();
    const received: string[] = [];
    const stop = session.subscribeReply((text) => received.push(text));
    session.offerReply("closed page");
    session.dock.set({ page: { id: "p1", title: "Plan" } });
    session.offerReply("  Watch   the\n shirt ");
    session.offerReply("   ");
    session.offerReply("x".repeat(301));
    session.offerReply({ text: "object" });
    session.offerReply("x".repeat(300));
    stop();
    session.offerReply("after unsubscribe");
    expect(received).toEqual(["Watch the shirt", "x".repeat(300)]);
  });
});

describe("reading a live page source", () => {
  it("asks only for the page, its version and the source id, and keeps the answer to itself", async () => {
    const read = vi.fn(async () => ({ value: [1], asOf: "2026-10-31T12:00:00.000Z" }));
    const answer = await readPageSource(
      { pages: { readSource: read } } as never,
      { id: "p1", version: 3, viewerSpaceId: "original" },
      "sales",
    );
    expect(read).toHaveBeenCalledWith(
      { pageId: "p1", version: 3, sourceId: "sales" },
      { signal: undefined, context: { spaceId: "original" } },
    );
    expect(answer).toEqual({ value: [1], asOf: "2026-10-31T12:00:00.000Z" });
  });

  it("reduces a failure to a code, whatever the server's message held", async () => {
    const failing = (code: string) =>
      ({
        pages: {
          readSource: async () => {
            throw Object.assign(new Error("acct_9 belongs to Alice"), { code });
          },
        },
      }) as never;
    const page = { id: "p1", version: 3 };
    expect(await readPageSource(failing("PAGE_SOURCE_NOT_CONNECTED"), page, "a")).toEqual({
      error: "not_connected",
    });
    expect(await readPageSource(failing("PAGE_SOURCE_RATE_LIMITED"), page, "a")).toEqual({
      error: "rate_limited",
    });
    expect(await readPageSource(failing("SOMETHING_ELSE"), page, "a")).toEqual({ error: "failed" });
  });
});

describe("page questions", () => {
  it("keeps a shared grant alive when the first page closes after approval", async () => {
    const grant = deferred<void>();
    const status = async () => ({
      scope: "space",
      version: "v1",
      recipients: [{ key: "model", use: "model", allowed: false }],
    });
    const allow = vi.fn((_input, options) => {
      options?.signal?.addEventListener("abort", () => grant.reject(new Error("cancelled")));
      return grant.promise;
    });
    const ask = vi.fn(async () => [{ kind: "answer", text: "ok" }]);
    const rpc = { aiConsent: { status, allow }, pages: { ask } } as never;
    const first = new AbortController();
    const page = { id: "p1", botId: "b1", groupId: null };
    const closed = askPageBot(rpc, page, "one", first.signal);
    const open = askPageBot(rpc, { ...page, id: "p2" }, "two");
    await flush();
    pendingVoiceConsent()!.finish(true);
    await flush();
    first.abort();
    grant.resolve();
    expect(await Promise.all([closed, open])).toEqual([null, "ok"]);
    expect(allow).toHaveBeenCalledOnce();
    expect(ask).toHaveBeenCalledOnce();
  });

  it("takes the person out of the page only for a question that asks for consent", async () => {
    const recipient = { key: "model", use: "model", allowed: false };
    const status = async () => ({ scope: "space", version: "v1", recipients: [recipient] });
    const ask = async () => [{ kind: "answer", text: "ok" }];
    const rpc = { aiConsent: { status, allow: async () => undefined }, pages: { ask } } as never;
    const page = { id: "p1", botId: "b1", groupId: null };
    const leavePage = vi.fn(async () => expect(pendingVoiceConsent()).toBeNull());

    const asked = askPageBot(rpc, page, "one", undefined, leavePage);
    await flush();
    expect(leavePage).toHaveBeenCalledOnce();
    pendingVoiceConsent()!.finish(true);
    expect(await asked).toBe("ok");

    recipient.allowed = true;
    expect(await askPageBot(rpc, page, "two", undefined, leavePage)).toBe("ok");
    expect(leavePage).toHaveBeenCalledOnce();
  });

  it("skips consent and ask RPCs when askPageBot receives an already-aborted signal", async () => {
    const status = vi.fn();
    const ask = vi.fn();
    const rpc = { aiConsent: { status }, pages: { ask } } as never;

    const answer = await askPageBot(
      rpc,
      { id: "p1", botId: "b1", groupId: null },
      "hello",
      AbortSignal.abort(),
    );

    expect(answer).toBeNull();
    expect(status).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });
});
