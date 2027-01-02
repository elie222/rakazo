// @vitest-environment ctrl-dom

import type { LiveThreadMessage } from "@rakazo/core";
import { resolveComposerSendPlan } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxScope, SendAttempt, SendPayload, UnsentDisk } from "./thread-feedback";
import {
  clearUnsentSends,
  configureUnsentSends,
  restoreUnsentSends,
  sendWaitingMessages,
  useThreadFeedback,
} from "./thread-feedback";

/**
 * Replays the concurrency traces verified by scripts/formal-models/outbox.tla against the real
 * mobile outbox boundary (thread-feedback.ts) with an idempotent (thread, clientNonce) server
 * and restartable disk storage.
 */
describe("mobile outbox TLA-ts trace replays", () => {
  let root: Root;
  let container: HTMLDivElement;
  let feedback: ReturnType<typeof useThreadFeedback>;
  let messages: LiveThreadMessage[];
  let scope: OutboxScope | null;
  let reachable: boolean;
  let persisted: SendAttempt[];
  let serverRows: Array<{ clientNonce: string; text: string; seq: number }>;
  let nonces: number;

  function Probe({ threadMessages }: { threadMessages: LiveThreadMessage[] }) {
    feedback = useThreadFeedback("bot-1", () => `nonce-${++nonces}`, threadMessages);
    return null;
  }

  function renderMessages(next: LiveThreadMessage[]) {
    messages = next;
    act(() => {
      root.render(createElement(Probe, { threadMessages: messages }));
    });
  }

  function payload(text = "same"): SendPayload {
    return {
      originThreadKey: "bot-1",
      displayText: text,
      replyPreview: null,
      botTarget: "bot-1",
      reroutedToGroup: false,
      plan: resolveComposerSendPlan({ text, mentions: [], hasAttachments: false }),
      attachments: [],
    };
  }

  function makeDisk(): UnsentDisk {
    return {
      admit: () => true,
      hydrate: async () => {},
      forget: () => {},
      save: (attempts) => {
        persisted = attempts.map(
          (attempt): SendAttempt =>
            attempt.state === "pending"
              ? {
                  ...attempt,
                  state: "queued",
                  acceptedSeq: undefined,
                  artifactIds: new Map(attempt.artifactIds),
                }
              : { ...attempt, artifactIds: new Map(attempt.artifactIds) },
        );
      },
      load: (session) =>
        persisted.map((entry) => ({
          ...entry,
          session,
          artifactIds: new Map(entry.artifactIds),
        })),
      clear: () => {
        persisted = [];
      },
    };
  }

  function acceptOnServer(clientNonce: string, text: string) {
    const existing = serverRows.find((row) => row.clientNonce === clientNonce);
    if (existing) return existing.seq;
    const seq = serverRows.length + 1;
    serverRows.push({ clientNonce, text, seq });
    return seq;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    messages = [];
    scope = {
      apiBase: "https://api.example.test",
      spaceId: "space-a",
      userId: "user-a",
      cacheSession: "ns-a",
    };
    reachable = true;
    persisted = [];
    serverRows = [];
    nonces = 0;
    clearUnsentSends();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    clearUnsentSends();
  });

  it("keeps one durable row per nonce across lost acknowledgement and retry (mutate-nonce-on-retry trace)", async () => {
    let dropFirstAck = true;
    configureUnsentSends({
      request: async (_proc, body) => {
        const { clientNonce, text } = body as { clientNonce: string; text: string };
        const seq = acceptOnServer(clientNonce, text);
        if (dropFirstAck) {
          dropFirstAck = false;
          throw Object.assign(new Error("Internal server error"), { status: 500 });
        }
        return { seq };
      },
      scope: () => scope,
      serverReachable: () => reachable,
      passwordChanging: () => false,
      disk: makeDisk(),
      errorText: (error) => (error instanceof Error ? error.message : String(error)),
      notDelivered: () => {},
    });
    restoreUnsentSends();
    renderMessages([]);

    const attempt = feedback.sendAttempt(payload("same"));
    await act(async () => {
      await feedback.send(attempt);
    });
    expect(attempt.state).toBe("failed");
    expect(serverRows).toHaveLength(1);

    // Retry must reuse the exact same clientNonce so the server replays seq 1 instead of duplicating.
    await act(async () => {
      await feedback.send(attempt, true);
    });
    expect(attempt.state).toBe("accepted");
    expect(attempt.acceptedSeq).toBe(1);
    expect(serverRows).toHaveLength(1);
  });

  it("rejects a stale session receipt and retries under the new session (remove-receipt-scope-guard trace)", async () => {
    const firstRpc = deferred<{ seq: number }>();
    let calls = 0;
    configureUnsentSends({
      request: async (_proc, body) => {
        calls += 1;
        const { clientNonce, text } = body as { clientNonce: string; text: string };
        const seq = acceptOnServer(clientNonce, text);
        if (calls === 1) return firstRpc.promise;
        return { seq };
      },
      scope: () => scope,
      serverReachable: () => reachable,
      passwordChanging: () => false,
      disk: makeDisk(),
      errorText: (error) => (error instanceof Error ? error.message : String(error)),
      notDelivered: () => {},
    });
    restoreUnsentSends();
    renderMessages([]);

    const attempt = feedback.sendAttempt(payload("same"));
    let sending!: Promise<boolean>;
    act(() => {
      sending = feedback.send(attempt);
    });
    await vi.waitFor(() => expect(calls).toBe(1));

    // Session switches while the first RPC is in flight.
    scope = { ...scope! };
    await act(async () => {
      firstRpc.resolve({ seq: 1 });
      await sending;
    });

    // Stale receipt requeued and retried under the new session, settling cleanly with the same seq.
    expect(calls).toBe(2);
    expect(attempt.state).toBe("accepted");
    expect(attempt.acceptedSeq).toBe(1);
    expect(serverRows).toHaveLength(1);
  });

  it("never lets the first echo hide a second identical send across reordered echoes (drop-after-seq-floor trace)", async () => {
    const secondRpc = deferred<{ seq: number }>();
    let calls = 0;
    configureUnsentSends({
      request: async (_proc, body) => {
        calls += 1;
        const { clientNonce, text } = body as { clientNonce: string; text: string };
        const seq = acceptOnServer(clientNonce, text);
        if (calls === 1) return { seq };
        return secondRpc.promise;
      },
      scope: () => scope,
      serverReachable: () => reachable,
      passwordChanging: () => false,
      disk: makeDisk(),
      errorText: (error) => (error instanceof Error ? error.message : String(error)),
      notDelivered: () => {},
    });
    restoreUnsentSends();
    renderMessages([]);

    const first = feedback.sendAttempt(payload("same"));
    const second = feedback.sendAttempt(payload("same"));
    let firstSend!: Promise<boolean>;
    let secondSend!: Promise<boolean>;
    act(() => {
      firstSend = feedback.send(first);
      secondSend = feedback.send(second);
    });
    await vi.waitFor(() => expect(calls).toBe(2));

    // Echo for message 1 arrives and retires message 1 while message 2 is still pending.
    renderMessages([
      {
        id: "durable-1",
        role: "user",
        seq: 1,
        blocks: [{ kind: "text", text: "same" }],
      },
    ]);

    // Both messages remain visible: 1 durable echo + 1 unmatched pending send.
    expect(feedback.unsentSends.map((a) => a.clientNonce)).toEqual([second.clientNonce]);

    // Now message 2 settles and its echo arrives.
    await act(async () => {
      secondRpc.resolve({ seq: 2 });
      await Promise.all([firstSend, secondSend]);
    });
    renderMessages([
      {
        id: "durable-1",
        role: "user",
        seq: 1,
        blocks: [{ kind: "text", text: "same" }],
      },
      {
        id: "durable-2",
        role: "user",
        seq: 2,
        blocks: [{ kind: "text", text: "same" }],
      },
    ]);
    expect(feedback.unsentSends).toEqual([]);
    expect(serverRows).toHaveLength(2);
  });

  it("delivers persisted queued sends after a simulated app restart (drop-disk-persist-on-enqueue trace)", async () => {
    reachable = false;
    const disk = makeDisk();
    configureUnsentSends({
      request: async (_proc, body) => {
        const { clientNonce, text } = body as { clientNonce: string; text: string };
        return { seq: acceptOnServer(clientNonce, text) };
      },
      scope: () => scope,
      serverReachable: () => reachable,
      passwordChanging: () => false,
      disk,
      errorText: (error) => (error instanceof Error ? error.message : String(error)),
      notDelivered: () => {},
    });
    restoreUnsentSends();
    renderMessages([]);

    const first = feedback.sendAttempt(payload("same"));
    const second = feedback.sendAttempt(payload("same"));
    await act(async () => {
      await feedback.send(first);
      await feedback.send(second);
    });
    expect(persisted).toHaveLength(2);

    // Simulate app restart without clearing persisted disk storage.
    const savedBeforeRestart = [...persisted];
    act(() => {
      clearUnsentSends();
      persisted = savedBeforeRestart;
      reachable = true;
      restoreUnsentSends();
    });

    await act(async () => {
      await sendWaitingMessages();
    });

    expect(serverRows).toHaveLength(2);
    expect(new Set(serverRows.map((row) => row.clientNonce))).toEqual(
      new Set([first.clientNonce, second.clientNonce]),
    );
  });
});
