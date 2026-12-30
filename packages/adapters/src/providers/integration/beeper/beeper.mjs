import { abortableDelay, deadlineSignal, withAbort } from "@rakazo/core/async";
import { readBoundedJsonResponse } from "@rakazo/core/http-response";
import { ProviderHttpError, providerHttp } from "../../../network/provider-http.js";

const ORIGIN = "http://127.0.0.1:23373";
const MAX_RESPONSE_BYTES = 1_000_000;
const REQUEST_TIMEOUT_MS = 5_000;
const DISCOVERY_TIMEOUT_MS = 20_000;
const ASK_TIMEOUT_MS = 120_000;
const HISTORY_INTERVAL_MS = 1_000;
const CHAT_PAGE_LIMIT = 50;
const HISTORY_PAGE_LIMIT = 5;

function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function pathId(value) {
  return nonempty(value) && value !== "." && value !== "..";
}

function museAccount(account) {
  if (
    !pathId(account?.accountID) ||
    account.status !== "connected" ||
    !nonempty(account.user?.id)
  ) {
    return false;
  }
  return [account.network, account.bridge?.type, account.bridge?.id].some(
    (label) =>
      typeof label === "string" &&
      ["muse", "meta muse", "meta-muse", "local-muse"].includes(label.trim().toLowerCase()),
  );
}

function accountName(account) {
  const identity = [account.user.fullName, account.user.username].find(nonempty);
  const bridge = [account.bridge?.provider, account.bridge?.id ?? account.bridge?.type].filter(
    nonempty,
  );
  const name = [account.network || "Muse", identity].filter(nonempty).join(" / ");
  return bridge.length ? `${name} (${bridge.join(" / ")})` : name;
}

function chatName(chat) {
  return nonempty(chat.title) ? chat.title : "Muse chat";
}

function chatParticipants(chat, account) {
  if (
    !pathId(chat?.id) ||
    chat.accountID !== account.accountID ||
    chat.type !== "single" ||
    chat.isReadOnly ||
    chat.merge ||
    chat.mergedIntoChatID
  ) {
    return undefined;
  }
  const { items, hasMore, total } = chat.participants ?? {};
  if (
    !Array.isArray(items) ||
    hasMore !== false ||
    total !== items.length ||
    total > 2 ||
    items.some((user) => !nonempty(user?.id) || user.isPending)
  ) {
    return undefined;
  }
  const self = items.find((user) => user.isSelf || user.id === account.user.id);
  const peers = items.filter((user) => user !== self);
  if (peers.length !== 1 || peers[0].isSelf || peers[0].id === self?.id) return undefined;
  return { selfId: self?.id, museId: peers[0].id };
}

function inChat(message, accountId, chatId) {
  return message?.accountID === accountId && message.chatID === chatId && pathId(message.id);
}

function replyInTurn(message, turn) {
  if (
    !inChat(message, turn.accountId, turn.chatId) ||
    turn.previousIds.has(message.id) ||
    message.senderID !== turn.museId ||
    message.isSender ||
    message.isDeleted ||
    message.isHidden ||
    (message.type != null && message.type !== "TEXT") ||
    !nonempty(message.text)
  ) {
    return undefined;
  }
  const timestamp = Date.parse(message.timestamp);
  if (!Number.isFinite(timestamp) || timestamp < turn.sentAt) return undefined;
  const linked = message.linkedMessageID === turn.outboundId;
  if (!linked && (message.linkedMessageID != null || !turn.sendConfirmed)) return undefined;
  return {
    id: message.id,
    text: message.text,
    linked,
    editedAt: message.editedTimestamp,
  };
}

function replyVersion({ id, text, linked, editedAt }) {
  return JSON.stringify([id, text, linked, editedAt]);
}

export class Beeper {
  #token;
  #fetch;

  constructor(token, fetchImpl = globalThis.fetch) {
    if (!nonempty(token)) throw new Error("A Beeper Desktop access token is required.");
    this.#token = token;
    this.#fetch = fetchImpl;
  }

  async #request(path, { params, signal, body, allowMissing = false } = {}) {
    const url = new URL(path, ORIGIN);
    url.search = new URLSearchParams(params).toString();
    const requestSignal = deadlineSignal(REQUEST_TIMEOUT_MS, signal);
    requestSignal.throwIfAborted();
    let response;
    try {
      response = await providerHttp({
        url: url.href,
        method: body ? "POST" : "GET",
        bearerToken: this.#token,
        headers: { Accept: "application/json" },
        body,
        signal: requestSignal,
        fetch: this.#fetch,
      });
    } catch (error) {
      requestSignal.throwIfAborted();
      if (error instanceof ProviderHttpError) {
        if (allowMissing && error.status === 404) return undefined;
        throw new Error(`Beeper Desktop returned HTTP ${error.status}.`);
      }
      throw new Error(
        body ? "Beeper Desktop send status is unknown." : "Could not reach Beeper Desktop.",
      );
    }
    try {
      return await readBoundedJsonResponse(response, MAX_RESPONSE_BYTES, requestSignal);
    } catch {
      requestSignal.throwIfAborted();
      throw new Error(
        body ? "Beeper Desktop send status is unknown." : "Beeper Desktop returned invalid JSON.",
      );
    }
  }

  async #accounts(signal) {
    const accounts = await this.#request("/v1/accounts", { signal });
    if (!Array.isArray(accounts))
      throw new Error("Beeper Desktop returned an invalid account list.");
    return accounts.filter(museAccount);
  }

  async #account(accountId, signal) {
    if (!pathId(accountId)) throw new Error("A Muse account must be selected in Beeper Desktop.");
    const accounts = (await this.#accounts(signal)).filter(
      (account) => account.accountID === accountId,
    );
    if (accounts.length !== 1)
      throw new Error("The selected Muse account is unavailable in Beeper Desktop.");
    return accounts[0];
  }

  async #page(path, params, signal) {
    const page = await this.#request(path, { params, signal });
    if (!Array.isArray(page?.items) || typeof page.hasMore !== "boolean") {
      throw new Error("Beeper Desktop returned an invalid page.");
    }
    return page;
  }

  async #list(path, params, signal, { cursor, direction = "before", pageLimit }) {
    const items = [];
    const cursors = new Set();
    for (let pageIndex = 0; pageIndex < pageLimit; pageIndex++) {
      const page = await this.#page(
        path,
        cursor ? { ...params, cursor, direction } : params,
        signal,
      );
      items.push(...page.items);
      if (!page.hasMore) return items;
      cursors.add(cursor);
      cursor = direction === "after" ? page.newestCursor : page.oldestCursor;
      if (!nonempty(cursor) || cursors.has(cursor))
        throw new Error("Beeper Desktop pagination stopped advancing.");
    }
    throw new Error("Beeper Desktop returned too many pages to verify this selection.");
  }

  async accounts() {
    const accounts = await this.#accounts(AbortSignal.timeout(DISCOVERY_TIMEOUT_MS));
    return accounts.map((account) => ({ id: account.accountID, name: accountName(account) }));
  }

  async chats(accountId) {
    const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
    const account = await this.#account(accountId, signal);
    const chats = await this.#list(
      "/v1/chats/search",
      { accountIDs: accountId, type: "single", limit: "100" },
      signal,
      { pageLimit: CHAT_PAGE_LIMIT },
    );
    return [
      ...new Map(
        chats
          .filter((chat) => chatParticipants(chat, account))
          .map((chat) => [chat.id, { id: chat.id, name: chatName(chat) }]),
      ).values(),
    ];
  }

  async #message(path, id, signal) {
    return this.#request(`${path}/${encodeURIComponent(id)}`, { signal, allowMissing: true });
  }

  async #waitForSend(path, pendingId, turn, text, signal) {
    for (;;) {
      const sent = await this.#message(path, pendingId, signal);
      if (sent !== undefined) {
        const fromSelf =
          turn.selfId === undefined
            ? sent?.isSender === true
            : sent?.senderID === turn.selfId && (sent.isSender === true || sent.isSender == null);
        if (
          !inChat(sent, turn.accountId, turn.chatId) ||
          !fromSelf ||
          !nonempty(sent.senderID) ||
          sent.senderID === turn.museId ||
          sent.isDeleted ||
          (sent.text != null && sent.text !== text) ||
          turn.previousIds.has(sent.id)
        ) {
          throw new Error("Beeper Desktop returned a send receipt for a different message.");
        }
        const status = sent.sendStatus?.status;
        if (status === "FAIL_PERMANENT" || status === "FAIL_RETRIABLE") {
          throw new Error("Beeper Desktop reported a failed send.");
        }
        const resolvedWithoutStatus = sent.sendStatus == null && sent.id !== pendingId;
        if (
          (status === "SUCCESS" || resolvedWithoutStatus) &&
          Number.isFinite(Date.parse(sent.timestamp))
        )
          return sent;
      }
      await abortableDelay(HISTORY_INTERVAL_MS, signal);
    }
  }

  async #waitForReply(path, cursor, turn, acceptReply, signal) {
    const offered = new Set();
    for (;;) {
      const messages = await this.#list(path, {}, signal, {
        cursor,
        direction: cursor ? "after" : "before",
        pageLimit: HISTORY_PAGE_LIMIT,
      });
      const replies = new Map();
      for (const message of messages) {
        const reply = replyInTurn(message, turn);
        if (reply) replies.set(reply.id, reply);
      }
      const linked = [...replies.values()].filter((reply) => reply.linked);
      const candidates = linked.length ? linked : [...replies.values()];
      if (linked.length > 1) candidates.length = 0;
      for (const candidate of candidates) {
        if (offered.has(replyVersion(candidate))) continue;
        const { id } = candidate;
        const current = await this.#message(path, id, signal);
        const reply = replyInTurn(current?.id === id ? current : undefined, turn);
        if (!reply) continue;
        const { text, linked } = reply;
        const version = replyVersion(reply);
        if (offered.has(version)) continue;
        offered.add(version);
        signal.throwIfAborted();
        if ((await withAbort(acceptReply({ text, linked }), signal)) !== true) continue;
        const latest = await this.#message(path, id, signal);
        const verified = replyInTurn(latest?.id === id ? latest : undefined, turn);
        if (verified && replyVersion(verified) === version) {
          signal.throwIfAborted();
          return text;
        }
      }
      await abortableDelay(HISTORY_INTERVAL_MS, signal);
    }
  }

  async destination(accountId, chatId, signal) {
    if (!pathId(chatId)) throw new Error("A Muse chat must be selected in Beeper Desktop.");
    const account = await this.#account(accountId, signal);
    const chatPath = `/v1/chats/${encodeURIComponent(chatId)}`;
    const chat = await this.#request(chatPath, { signal });
    const participants = chat?.id === chatId && chatParticipants(chat, account);
    if (!participants)
      throw new Error("The selected Muse chat is unavailable or cannot receive messages.");
    return {
      accountId,
      chatId,
      label: `${chatName(chat)} (${accountName(account)})`,
      ...participants,
    };
  }

  async #prepare(accountId, chatId, approval, signal) {
    const destination = await this.destination(accountId, chatId, signal);
    if (approval && Object.entries(destination).some(([key, value]) => value !== approval[key])) {
      throw Object.assign(new Error("The Muse destination changed before sending."), {
        code: "MUSE_DESTINATION_CHANGED",
      });
    }
    const path = `/v1/chats/${encodeURIComponent(chatId)}/messages`;
    const snapshot = await this.#page(path, undefined, signal);
    const cursor = snapshot.items.length ? snapshot.newestCursor : undefined;
    if (snapshot.items.length && !nonempty(cursor))
      throw new Error("Beeper Desktop did not return a history cursor.");
    const previousIds = new Set(
      snapshot.items.filter((item) => inChat(item, accountId, chatId)).map((item) => item.id),
    );
    return { path, cursor, turn: { ...destination, previousIds } };
  }

  async ask({ accountId, chatId, approval, text, signal, onSent, acceptReply }) {
    if (
      !pathId(chatId) ||
      !nonempty(text) ||
      typeof onSent !== "function" ||
      typeof acceptReply !== "function"
    ) {
      throw new Error("A Muse chat, question and confirmation callbacks are required.");
    }
    const operationSignal = deadlineSignal(ASK_TIMEOUT_MS, signal);
    const { path, cursor, turn } = await this.#prepare(
      accountId,
      chatId,
      approval,
      operationSignal,
    ).catch((error) => {
      operationSignal.throwIfAborted();
      if (error?.code === "MUSE_DESTINATION_CHANGED") throw error;
      throw Object.assign(error, { code: "MUSE_NOT_SENT" });
    });
    const receipt = await this.#request(path, { signal: operationSignal, body: { text } });
    const pendingId = receipt?.pendingMessageID;
    if (!pathId(pendingId)) throw new Error("Beeper Desktop send status is unknown.");
    await withAbort(onSent({ pendingMessageId: pendingId }), operationSignal);
    if (receipt.chatID !== chatId)
      throw new Error("Beeper Desktop routed the question to a different chat.");

    try {
      const outbound = await this.#waitForSend(path, pendingId, turn, text, operationSignal);
      return await this.#waitForReply(
        path,
        cursor,
        {
          ...turn,
          outboundId: outbound.id,
          sendConfirmed: outbound.sendStatus?.status === "SUCCESS",
          sentAt: Date.parse(outbound.timestamp),
        },
        acceptReply,
        operationSignal,
      );
    } catch (error) {
      operationSignal.throwIfAborted();
      throw error;
    }
  }
}
