import assert from "node:assert/strict";
import test from "node:test";
import { Beeper } from "./beeper.mjs";

const account = {
  accountID: "local-muse_fixture",
  bridge: { id: "local-muse", provider: "local", type: "muse" },
  network: "Muse",
  status: "connected",
  user: { id: "@self:fixture", fullName: "Test user" },
};
const chat = {
  id: "!side:local-muse.fixture",
  accountID: account.accountID,
  title: "Fixture side chat",
  type: "single",
  participants: {
    items: [{ id: account.user.id, isSelf: true }, { id: "@muse:fixture" }],
    total: 2,
    hasMore: false,
  },
};
const chatPath = `/v1/chats/${encodeURIComponent(chat.id)}`;
const messagesPath = `${chatPath}/messages`;
const pendingId = "queued/message";
const pendingPath = `${messagesPath}/${encodeURIComponent(pendingId)}`;
const question = "Please answer this question.";
const outbound = {
  id: "confirmed",
  accountID: account.accountID,
  chatID: chat.id,
  senderID: account.user.id,
  isSender: true,
  timestamp: "2026-12-30T05:00:01.000Z",
  sendStatus: { status: "SUCCESS" },
  text: question,
};

function reply(id, fields) {
  return {
    id,
    accountID: account.accountID,
    chatID: chat.id,
    senderID: "@muse:fixture",
    timestamp: "2026-12-30T05:00:02.000Z",
    type: "TEXT",
    text: id,
    ...fields,
  };
}

function page(items, fields) {
  return { items, hasMore: false, newestCursor: "newest", oldestCursor: "oldest", ...fields };
}

function fixture(overrides = {}) {
  const requests = [];
  const sends = [];
  const receipts = [];
  const before = overrides.before ?? page([]);
  const current = new Map();
  const request = async (input, options) => {
    const url = new URL(input);
    const headers = new Headers(options.headers);
    assert.equal(url.origin, "http://127.0.0.1:23373");
    assert.equal(options.redirect, "error");
    assert.equal(headers.get("Authorization"), "Bearer test-token");
    options.signal.throwIfAborted();
    requests.push({ method: options.method, path: url.pathname });
    if (options.method === "POST") {
      assert.equal(url.pathname, messagesPath);
      assert.equal(headers.get("Content-Type"), "application/json");
      sends.push(JSON.parse(options.body));
      return overrides.post
        ? overrides.post()
        : Response.json({ chatID: chat.id, pendingMessageID: pendingId });
    }
    if (url.pathname === "/v1/accounts") return Response.json(overrides.accounts ?? [account]);
    if (url.pathname === "/v1/chats/search")
      return Response.json(overrides.search(url.searchParams));
    if (url.pathname === chatPath) return Response.json(overrides.chat ?? chat);
    if (url.pathname === pendingPath) {
      assert.deepEqual(receipts, [{ pendingMessageId: pendingId }]);
      return overrides.sent ? overrides.sent() : Response.json(outbound);
    }
    if (url.pathname === messagesPath) {
      return Response.json(sends.length ? overrides.history(url.searchParams, current) : before);
    }
    assert.ok(url.pathname.startsWith(`${messagesPath}/`));
    const id = decodeURIComponent(url.pathname.slice(messagesPath.length + 1));
    const message = current.get(id);
    return message ? Response.json(message) : new Response(null, { status: 404 });
  };
  const beeper = new Beeper("test-token", request);
  return {
    beeper,
    requests,
    sends,
    receipts,
    ask: (fields) =>
      beeper.ask({
        accountId: account.accountID,
        chatId: chat.id,
        text: question,
        async onSent(receipt) {
          receipts.push(receipt);
        },
        async acceptReply() {
          assert.fail("Unexpected reply prompt");
        },
        ...fields,
      }),
  };
}

test("discovers connected Muse accounts and paginates writable direct chats on the chosen account", async () => {
  const second = { ...chat, id: "side-two", title: "Second side chat" };
  const { beeper, sends } = fixture({
    accounts: [
      account,
      {
        ...account,
        accountID: "other-network",
        bridge: { id: "local-whatsapp" },
        network: "WhatsApp",
      },
      { ...account, accountID: "disconnected-muse", status: "disconnected" },
    ],
    search(params) {
      assert.deepEqual(params.getAll("accountIDs"), [account.accountID]);
      assert.equal(params.get("type"), "single");
      if (params.get("cursor") === null) {
        return page(
          [
            chat,
            { ...chat, id: "wrong-account", accountID: "other-network" },
            { ...chat, id: "group", type: "group" },
            { ...chat, id: "read-only", isReadOnly: true },
            { ...chat, id: "merged", merge: { chatIDs: [chat.id] } },
            { ...chat, id: "merged-member", mergedIntoChatID: "merged" },
            {
              ...chat,
              id: "unverified-participants",
              participants: { ...chat.participants, hasMore: true },
            },
          ],
          { hasMore: true, oldestCursor: "page 2/+" },
        );
      }
      assert.equal(params.get("cursor"), "page 2/+");
      assert.equal(params.get("direction"), "before");
      return page([second, chat]);
    },
  });

  assert.deepEqual(await beeper.accounts(), [
    { id: account.accountID, name: "Muse / Test user (local / local-muse)" },
  ]);
  assert.deepEqual(await beeper.chats(account.accountID), [
    { id: chat.id, name: chat.title },
    { id: second.id, name: second.title },
  ]);
  assert.deepEqual(sends, []);
});

test("stops a repeated chat cursor without returning a partial selection", async () => {
  const { beeper } = fixture({ search: () => page([chat], { hasMore: true }) });
  await assert.rejects(beeper.chats(account.accountID), /pagination stopped advancing/);
});

test("validates the pinned account, chat, and history before dispatch", async (t) => {
  for (const [name, overrides, fields, error] of [
    ["foreign account", {}, { accountId: "other" }, /account is unavailable/],
    ["foreign chat", { chat: { ...chat, accountID: "other" } }, {}, /chat is unavailable/],
    ["read-only chat", { chat: { ...chat, isReadOnly: true } }, {}, /chat is unavailable/],
    ["merged chat", { chat: { ...chat, merge: {} } }, {}, /chat is unavailable/],
    [
      "missing history cursor",
      { before: page([reply("old")], { newestCursor: "" }) },
      {},
      /history cursor/,
    ],
    ["already cancelled", {}, { signal: AbortSignal.abort() }, { name: "AbortError" }],
  ]) {
    await t.test(name, async () => {
      const { ask, sends, receipts } = fixture(overrides);
      await assert.rejects(ask(fields), error);
      assert.deepEqual(sends, []);
      assert.deepEqual(receipts, []);
    });
  }
});

test("offers only a new Muse reply linked to the confirmed send in the pinned chat", async () => {
  const link = { linkedMessageID: outbound.id };
  const accepted = reply("answer", { ...link, text: "It worked." });
  const old = reply("old-message", { ...link, timestamp: "2026-12-30T05:00:00.000Z" });
  let sendReads = 0;
  const { ask, sends, receipts, requests } = fixture({
    before: page([old], { newestCursor: "bookmark /+" }),
    sent() {
      sendReads++;
      return sendReads === 1 ? new Response(null, { status: 404 }) : Response.json(outbound);
    },
    history(params, current) {
      assert.equal(params.get("direction"), "after");
      assert.deepEqual(sends, [{ text: question }]);
      if (params.get("cursor") === "bookmark /+") {
        return page(
          [
            { ...old, text: "Old reply edited", timestamp: accepted.timestamp },
            reply("wrong-account", { ...link, accountID: "other" }),
            reply("wrong-chat", { ...link, chatID: "other" }),
            reply("wrong-sender", { ...link, senderID: "@other:fixture" }),
            reply("echo", { ...link, isSender: true }),
            reply("deleted", { ...link, isDeleted: true }),
            reply("hidden", { ...link, isHidden: true }),
            reply("notice", { ...link, type: "NOTICE" }),
            reply("wrong-link", { linkedMessageID: pendingId }),
            reply("another-turn", { linkedMessageID: "a-different-send" }),
            reply("unlinked-chat-traffic"),
          ],
          { hasMore: true, newestCursor: "next /+" },
        );
      }
      assert.equal(params.get("cursor"), "next /+");
      current.set(accepted.id, accepted);
      return page([accepted, accepted]);
    },
  });
  const offers = [];

  const result = await ask({
    acceptReply: async (offer) => {
      offers.push(offer);
      return true;
    },
  });

  assert.equal(result, "It worked.");
  assert.deepEqual(offers, [{ text: "It worked.", linked: true }]);
  assert.deepEqual(sends, [{ text: question }]);
  assert.deepEqual(receipts, [{ pendingMessageId: pendingId }]);
  assert.ok(
    requests.findIndex(({ method }) => method === "POST") >
      requests.findIndex(({ path }) => path === messagesPath),
  );
});

test("waits for the send receipt to be recorded before reading replies", async () => {
  const answer = reply("answer", { linkedMessageID: outbound.id });
  const { ask, requests, receipts } = fixture({
    sent: () => Response.json({ ...outbound, isSender: undefined }),
    history(_params, current) {
      current.set(answer.id, answer);
      return page([answer]);
    },
  });
  const recording = Promise.withResolvers();
  const recorded = Promise.withResolvers();
  const result = ask({
    async onSent(receipt) {
      recording.resolve();
      await recorded.promise;
      receipts.push(receipt);
    },
    async acceptReply() {
      return true;
    },
  });

  await recording.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    requests.some(({ path }) => path === pendingPath),
    false,
  );
  recorded.resolve();

  assert.equal(await result, answer.text);
  assert.deepEqual(receipts, [{ pendingMessageId: pendingId }]);
});

test("without bridge send status, waits for a reply linked to the resolved message", async () => {
  const unrelated = reply("unrelated");
  const answer = reply("answer", { linkedMessageID: outbound.id });
  let reads = 0;
  const { ask, sends } = fixture({
    sent: () => Response.json({ ...outbound, sendStatus: undefined }),
    history(_params, current) {
      current.set(unrelated.id, unrelated);
      if (++reads > 1) current.set(answer.id, answer);
      return page([...current.values()]);
    },
  });
  const offers = [];
  const result = await ask({
    signal: AbortSignal.timeout(4_000),
    async acceptReply(offer) {
      offers.push(offer);
      return true;
    },
  });
  assert.equal(result, answer.text);
  assert.deepEqual(offers, [{ text: answer.text, linked: true }]);
  assert.equal(sends.length, 1);
});

test("an unchanged pending ID without status does not confirm the outgoing message", async () => {
  const stop = new AbortController();
  const { ask, sends } = fixture({
    sent() {
      setImmediate(() => stop.abort());
      return Response.json({ ...outbound, id: pendingId, sendStatus: undefined });
    },
    history(_params, current) {
      const linked = reply("linked", { linkedMessageID: pendingId });
      current.set(linked.id, linked);
      return page([linked]);
    },
  });
  let offered = false;
  await assert.rejects(
    ask({
      signal: stop.signal,
      async acceptReply() {
        offered = true;
        return true;
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(offered, false);
  assert.deepEqual(sends, [{ text: question }]);
});

test("requires explicit acceptance of unlinked Muse text and reoffers an edited version", async () => {
  let answer = reply("unlinked", { text: "Draft" });
  const offers = [];
  const { ask, sends } = fixture({
    history(_params, current) {
      current.set(answer.id, answer);
      return page([answer, reply("older", { timestamp: "2026-12-30T04:59:00.000Z" })]);
    },
  });

  const result = await ask({
    async acceptReply(offer) {
      offers.push(offer);
      if (offer.text === "Draft") {
        answer = { ...answer, text: "Revised", editedTimestamp: "2026-12-30T05:00:04.000Z" };
        return false;
      }
      return true;
    },
  });

  assert.equal(result, "Revised");
  assert.deepEqual(offers, [
    { text: "Draft", linked: false },
    { text: "Revised", linked: false },
  ]);
  assert.deepEqual(sends, [{ text: question }]);
});

test("checks again after acceptance and never returns an edited or deleted version without approval", async () => {
  const link = { linkedMessageID: outbound.id };
  const first = reply("first", { ...link, text: "About to be removed" });
  const second = reply("second", { ...link, text: "About to be edited" });
  const final = { ...second, text: "Final", editedTimestamp: "2026-12-30T05:00:04.000Z" };
  const offers = [];
  let currentMessages;
  const { ask } = fixture({
    history(_params, current) {
      currentMessages = current;
      if (offers.length === 0) current.set(first.id, first);
      if (offers.length === 1) current.set(second.id, second);
      return page([...current.values()]);
    },
  });

  const result = await ask({
    async acceptReply({ text }) {
      offers.push(text);
      if (text === first.text) currentMessages.delete(first.id);
      if (text === second.text) currentMessages.set(second.id, final);
      return true;
    },
  });

  assert.equal(result, "Final");
  assert.deepEqual(offers, ["About to be removed", "About to be edited", "Final"]);
});

test("waits for a user decision without treating matching links as proof of completion", async () => {
  const controller = new AbortController();
  const answer = reply("answer", { linkedMessageID: outbound.id });
  const { ask, sends } = fixture({
    history(_params, current) {
      current.set(answer.id, answer);
      return page([answer]);
    },
  });

  await assert.rejects(
    ask({
      signal: controller.signal,
      acceptReply() {
        queueMicrotask(() => controller.abort());
        return new Promise(() => {});
      },
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(sends, [{ text: question }]);
});

test("a timeout while waiting for a reply leaves the original send recorded", async () => {
  const controller = new AbortController();
  const { ask, sends, receipts } = fixture({
    history() {
      setTimeout(() => controller.abort(new DOMException("Test deadline", "TimeoutError")), 10);
      return page([]);
    },
  });

  await assert.rejects(ask({ signal: controller.signal }), { name: "TimeoutError" });
  assert.deepEqual(sends, [{ text: question }]);
  assert.deepEqual(receipts, [{ pendingMessageId: pendingId }]);
});

test("fails closed when Beeper cannot reconcile post-send history within the page limit", async () => {
  let reads = 0;
  const { ask, sends } = fixture({
    history() {
      reads++;
      return page([], { hasMore: true, oldestCursor: `older-${reads}` });
    },
  });

  await assert.rejects(ask(), /too many pages/);
  assert.deepEqual(sends, [{ text: question }]);
});

test("does not offer ambiguous linked replies or replay a rejected reply", async (t) => {
  for (const ambiguous of [true, false]) {
    await t.test(ambiguous ? "ambiguous" : "rejected", async () => {
      const controller = new AbortController();
      const first = reply("first", { linkedMessageID: outbound.id });
      const second = reply("second", { linkedMessageID: outbound.id });
      let reads = 0;
      const offers = [];
      const { ask, sends } = fixture({
        history(_params, current) {
          reads++;
          if (reads === 3) controller.abort();
          current.set(first.id, first);
          if (ambiguous) current.set(second.id, second);
          return page([...current.values()]);
        },
      });
      await assert.rejects(
        ask({
          signal: controller.signal,
          async acceptReply(offer) {
            offers.push(offer);
            return false;
          },
        }),
        { name: "AbortError" },
      );
      assert.deepEqual(offers, ambiguous ? [] : [{ text: first.text, linked: true }]);
      assert.deepEqual(sends, [{ text: question }]);
    });
  }
});

test("does not retry failed, uncertain, or misrouted sends", async (t) => {
  for (const [name, overrides, error, recorded] of [
    [
      "connection lost after POST",
      {
        post() {
          throw new TypeError("lost connection");
        },
      },
      /send status is unknown/,
      false,
    ],
    [
      "send response unreadable",
      { post: () => new Response("invalid JSON") },
      /send status is unknown/,
      false,
    ],
    [
      "send denied",
      { post: () => new Response("ignored details", { status: 403 }) },
      /HTTP 403/,
      false,
    ],
    [
      "different destination",
      { post: () => Response.json({ chatID: "wrong-chat", pendingMessageID: pendingId }) },
      /different chat/,
      true,
    ],
    [
      "foreign confirmation",
      { sent: () => Response.json({ ...outbound, senderID: "@other:fixture" }) },
      /receipt for a different message/,
      true,
    ],
    [
      "different outgoing text",
      { sent: () => Response.json({ ...outbound, text: "Another message." }) },
      /receipt for a different message/,
      true,
    ],
    [
      "bridge reports failure",
      { sent: () => Response.json({ ...outbound, sendStatus: { status: "FAIL_RETRIABLE" } }) },
      /reported a failed send/,
      true,
    ],
  ]) {
    await t.test(name, async () => {
      const { ask, sends, receipts } = fixture(overrides);
      await assert.rejects(ask(), error);
      assert.deepEqual(sends, [{ text: question }]);
      assert.deepEqual(receipts, recorded ? [{ pendingMessageId: pendingId }] : []);
    });
  }
});
