// @vitest-environment ctrl-dom
import type { MessageBlock } from "@rakazo/contracts";
import { THREAD_MESSAGE_TEXT_MAX_LENGTH } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { expect, it, vi } from "vitest";
import { rpc } from "../../api/api";
import { handOffCart } from "../../composer/cart-composer";
import { offerComposerText } from "../../composer/composer-offer";
import { hapticImpact, hapticSuccess } from "../../native/haptics";
import { startWorkActivity } from "../../notifications/work-activity";
import * as feedbackModule from "./thread-feedback";

const navigation = vi.hoisted(() => ({
  focused: true,
  isFocused() {
    return this.focused;
  },
}));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../../native/haptics", () => ({ hapticImpact: vi.fn(), hapticSuccess: vi.fn() }));
vi.mock("expo-router", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useNavigation: () => navigation,
}));
vi.mock("../../api/api", () => ({
  currentApiBase: () => "https://app.example",
  rpc: vi.fn(),
  selectedSpaceId: () => null,
}));
vi.mock("../../notifications/live-notifications", () => ({
  resumeLiveNotifications: async () => undefined,
}));
vi.mock("../../notifications/focus-prompt", () => ({ cancelFocusPrompt: () => undefined }));
const { prepareUnsentSends, tryPrepareUnsentSendsSync } = vi.hoisted(() => ({
  prepareUnsentSends: vi.fn(async (): Promise<void> => undefined),
  tryPrepareUnsentSendsSync: vi.fn(() => false),
}));
vi.mock("./unsent-sends", () => ({ prepareUnsentSends, tryPrepareUnsentSendsSync }));
vi.mock("../../api/session", () => ({
  loadSessionToken: async () => "token",

  currentSessionGeneration: () => 1,
  registerSessionDiskCache: () => undefined,
}));
vi.mock("../../pages/page-runtime", () => ({ loadPageRuntime: async () => "" }));
vi.mock("../../notifications/work-activity", () => ({ startWorkActivity: vi.fn() }));

const { useThreadSend } = await import("./thread-send");
const { deliverSend } = feedbackModule;
const { offerPageReply } = await import("../../pages/pages");

type Sender = ReturnType<typeof useThreadSend>;
const card = (id: string, pageId: string): { id: string; role: "bot"; blocks: MessageBlock[] } => ({
  id,
  role: "bot",
  blocks: [{ kind: "page", pageId, version: 1, title: `Page ${pageId}` }],
});
const said = (id: string, text: string) => ({
  id,
  role: "user" as const,
  blocks: [{ kind: "text" as const, text }],
});

/** The chat's sender with `messages` loaded, a composer holding what replies add to it. */
async function chat(
  messages: object[],
  shown: { botId: string; threadId: string } | object = {},
  onScreen?: string,
  sideThreadId?: string,
  chainReplyId?: string,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const payloads: unknown[] = [];
  let sender!: Sender;
  let draft = "";
  const snapRef = { current: { messages, ...shown } as object };
  let attachmentKey = "bot:bot-1";
  const feedback = {
    setError: () => undefined,
    sendAttempt: (payload: unknown) => {
      payloads.push(payload);
      return { payload, clientNonce: "n1", artifactIds: new Map(), state: "queued" };
    },
    send: async () => undefined,
  };
  function Harness() {
    sender = useThreadSend({
      sideThreadId,
      chainReplyId,
      botId: "bot-1",
      readOnly: false,
      threadKey: sideThreadId ?? "bot-1",
      history: {
        snapRef,
        pinnedAroundRef: { current: null },
        jumpScrollTarget: { current: null },
      },
      scroll: { follow: () => undefined, behavior: { current: { onOwnSend: () => undefined } } },
      feedback,
      attachments: {
        attachmentKey,
        pendingAttachments: [],
        setPendingAttachments: () => undefined,
        setAttachmentNotice: () => undefined,
        importingShare: { current: false },
      },
      mentionBotsRef: { current: [] },
      activeBotId: { current: "bot-1" },
      activeGroupId: { current: undefined },
      isCurrentTarget: () => true,
      refresh: async () => undefined,
      showLatest: () => undefined,
      markCaughtUp: () => undefined,
      openBotChat: () => undefined,
      shownThreadIdRef: { current: onScreen },
    } as never);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Harness)));
  const focus = vi.fn();
  sender.composerRef.current = {
    focus,
    snapshot: () => ({
      promptText: draft,
      mentions: [],
      skills: [],
      replyTargetId: sender.replyTarget?.id,
      replyQuotes: [],
      attachmentIds: [],
    }),
    addReply: (text: string) => {
      draft = draft ? `${draft} ${text}` : text;
    },
    reset: () => {
      draft = "";
    },
  } as never;
  const sent = async (): Promise<Record<string, unknown> | undefined> => {
    payloads.length = 0;
    await act(async () => sender.send());
    const request = vi.fn(async () => ({ seq: 1 }));
    const payload = payloads.at(-1) as Parameters<typeof deliverSend>[0];
    const attempt = { clientNonce: "n1", artifactIds: new Map() };
    await deliverSend(payload, attempt as never, request as never);
    return payload
      ? ((request.mock.calls.at(-1) as unknown[] | undefined)?.[1] as never)
      : undefined;
  };
  return {
    sender: () => sender,
    focus,
    root,
    sent,
    snapRef,
    payloads,
    moveChat: (key: string) =>
      act(async () => {
        attachmentKey = key;
        root.render(createElement(Harness));
      }),
    tapOnPage: (pageId: string, title: string, text: string) =>
      act(async () => {
        offerPageReply("bot-1", { text, page: { id: pageId, title } });
        sender.receivePageReply();
      }),
  };
}

it("routes a side chat offer to its mounted draft while the main chat stays open", async () => {
  const main = await chat([]);
  const side = await chat([], {}, undefined, "side-1");
  try {
    const draft = () => main.sender().composerRef.current!.snapshot().promptText;
    main.sender().composerRef.current!.addReply("Existing");
    side.sender().offerText("Buy tea");
    expect(draft()).toBe("Existing");
    expect(side.sender().composerRef.current!.snapshot().promptText).toBe("Buy tea");
  } finally {
    await act(async () => {
      side.root.unmount();
      main.root.unmount();
    });
  }
});

it("keeps purchase offers out of a dictation send even when dictation starts during checkout", async () => {
  const view = await chat([], { botId: "bot-1", threadId: "chat" });
  try {
    const handle = view.sender().composerRef.current!;
    handle.addReply("Voice draft");
    const checkout = () => view.sender().checkoutComposer("chat");
    await expect(
      handOffCart(
        ["entry"],
        async () => {
          handle.dictationPending = true;
          return [
            {
              entryId: "entry",
              messageId: "card",
              index: 0,
              item: { title: "Tea", href: "https://shop.example.test/tea", images: [] },
            },
          ];
        },
        checkout,
      ),
    ).rejects.toThrow();
    offerComposerText("bot-1", "Buy tea");
    expect(handle.snapshot().promptText).toBe("Voice draft");
    handle.dictationPending = false;
    expect(checkout()).toBeDefined();
  } finally {
    await act(async () => view.root.unmount());
  }
});

it("taps only valid sends and confirms delivery only for the visible chat", async () => {
  let delivered!: Parameters<typeof feedbackModule.subscribeDelivered>[0];
  const subscription = vi
    .spyOn(feedbackModule, "subscribeDelivered")
    .mockImplementation((listener) => {
      delivered = listener;
      return () => {};
    });
  const view = await chat([]);
  vi.mocked(hapticImpact).mockClear();
  vi.mocked(hapticSuccess).mockClear();
  try {
    await act(async () => view.sender().send());
    expect(hapticImpact).not.toHaveBeenCalled();
    view.sender().composerRef.current?.addReply("Hello");
    await act(async () => view.sender().send());
    expect(hapticImpact).toHaveBeenCalledTimes(1);
    expect(hapticSuccess).not.toHaveBeenCalled();
    const attempt = {
      payload: {
        originThreadKey: "bot-1",
        initialBotTarget: "bot-1",
        botTarget: "bot-1",
        plan: {},
      },
    } as Parameters<typeof delivered>[0];
    delivered(attempt);
    expect(hapticSuccess).toHaveBeenCalledTimes(1);
    navigation.focused = false;
    delivered(attempt);
    navigation.focused = true;
    delivered({ ...attempt, payload: { ...attempt.payload, originThreadKey: "bot-2" } });
    expect(hapticSuccess).toHaveBeenCalledTimes(1);
  } finally {
    navigation.focused = true;
    await act(async () => view.root.unmount());
    subscription.mockRestore();
  }
});

it("binds a send to the chat on screen before its messages load", async () => {
  const view = await chat([], {}, "private-1");
  try {
    view.sender().composerRef.current?.addReply("before the page loads");
    expect(await view.sent()).toMatchObject({ expectedThreadId: "private-1" });
  } finally {
    await act(async () => view.root.unmount());
  }
});

it("drops a send whose chat moved between private and shared while it was prepared", async () => {
  const view = await chat([], { botId: "bot-1", threadId: "private-1" });
  try {
    prepareUnsentSends.mockImplementationOnce(async () => {
      view.snapRef.current = { messages: [], botId: "bot-1", threadId: "shared-1" };
    });
    view.sender().composerRef.current?.addReply("for me only");
    await act(async () => view.sender().send());
    expect(view.payloads).toEqual([]);
  } finally {
    await act(async () => view.root.unmount());
  }
});

it("shows the bots at work outside the app once the server accepts a run", async () => {
  let delivered!: Parameters<typeof feedbackModule.subscribeDelivered>[0];
  const subscription = vi
    .spyOn(feedbackModule, "subscribeDelivered")
    .mockImplementation((listener) => {
      delivered = listener;
      return () => {};
    });
  const view = await chat([]);
  vi.mocked(startWorkActivity).mockClear();
  try {
    const payload = { originThreadKey: "bot-1", botTarget: "bot-1", plan: {} };
    delivered({ payload, spaceId: "space-1" } as never);
    expect(startWorkActivity).not.toHaveBeenCalled();
    // From a chat the user has left, too: the card is for when they are elsewhere.
    navigation.focused = false;
    delivered({
      payload,
      spaceId: "space-1",
      acceptedRun: { runId: "run-1", taskId: "task-1" },
    } as never);
    expect(startWorkActivity).toHaveBeenCalledWith({
      title: "",
      spaceId: "space-1",
      target: { botId: "bot-1" },
    });
  } finally {
    navigation.focused = true;
    await act(async () => view.root.unmount());
    subscription.mockRestore();
  }
});

it("does not confirm a card answer accepted after navigation leaves the mounted chat", async () => {
  const accept = deferred();
  vi.mocked(rpc).mockReturnValueOnce(accept.promise as never);
  const view = await chat([]);
  vi.mocked(hapticSuccess).mockClear();
  try {
    const saving = view.sender().answer({ id: "ask-1", runId: "run-1" } as never, "yes");
    navigation.focused = false;
    accept.resolve();
    await saving;
    expect(hapticSuccess).not.toHaveBeenCalled();
    navigation.focused = true;
    await view.sender().answer({ id: "ask-2", runId: "run-1" } as never, "yes");
    expect(hapticSuccess).toHaveBeenCalledOnce();
  } finally {
    navigation.focused = true;
    await act(async () => view.root.unmount());
  }
});

it("keeps regular sends in the chain and honors an explicit reply instead", async () => {
  const first = said("first", "First");
  const view = await chat([first, said("latest", "Latest")], {}, undefined, undefined, "latest");
  await act(async () => view.sender().composerRef.current?.addReply("Continue"));
  expect(await view.sent()).toMatchObject({ replyToMessageId: "latest" });
  await act(async () => view.sender().replyToMessage(first));
  await act(async () => view.sender().composerRef.current?.addReply("About the first"));
  expect(await view.sent()).toMatchObject({ replyToMessageId: "first" });
  await act(async () => view.root.unmount());
});

it("targets a saved running helper from the ordinary Reply action", async () => {
  const helper = {
    id: "card",
    role: "bot",
    blocks: [
      { kind: "subagent", agentId: "a", name: "Scout", task: "Find venues", status: "running" },
    ],
  };
  const view = await chat([helper]);
  await act(async () => view.sender().replyToMessage(helper as never));
  await act(async () => view.sender().composerRef.current?.addReply("For twelve"));
  expect(await view.sent()).toMatchObject({ replyToMessageId: "card", helperReply: true });
  await act(async () => view.root.unmount());
});

it("sends a page's reply about that page: its card here, else a link, over an earlier pick", async () => {
  // Two pages in the chat; the older one's reply answers its own card, not the newest page.
  const twoPages = await chat([card("m1", "p-old"), card("m2", "p-new"), said("m3", "hi")]);
  await twoPages.tapOnPage("p-old", "Old plan", "Use option B");
  expect(await twoPages.sent()).toMatchObject({
    botId: "bot-1",
    text: "Use option B",
    replyToMessageId: "m1",
    fromPage: true,
    replyQuote: undefined,
  });

  // A message picked to reply to before the page opened gives way to the page.
  await act(async () => twoPages.sender().replyToMessage(said("m3", "hi") as never));
  await twoPages.tapOnPage("p-new", "New plan", "Ship it");
  expect(await twoPages.sent()).toMatchObject({ replyToMessageId: "m2", fromPage: true });
  await act(async () => twoPages.root.unmount());

  // The page's card isn't loaded here: the message names the page instead.
  const noCard = await chat([said("m3", "hi")]);
  await act(async () => noCard.sender().replyToMessage(said("m3", "hi") as never));
  await noCard.tapOnPage("p-old", "Q3 [draft]", "Use option B");
  const linked = await noCard.sent();
  expect(linked).toMatchObject({ text: "> [Q3 \\[draft\\]](page:p-old)\n\nUse option B" });
  expect([linked?.replyToMessageId, linked?.fromPage]).toEqual([undefined, undefined]);

  // Once sent, the next message is the user's own again.
  await act(async () => noCard.sender().composerRef.current?.addReply("just text"));
  expect(await noCard.sent()).toMatchObject({ text: "just text", fromPage: undefined });
  await act(async () => noCard.root.unmount());
});

it("keeps a reply the user picks after the page's reply lands", async () => {
  const picked = await chat([card("m1", "p-old"), said("m3", "hi")]);
  await picked.tapOnPage("p-old", "Old plan", "Use option B");
  await act(async () => picked.sender().replyToMessage(said("m3", "hi") as never));
  expect(await picked.sent()).toMatchObject({
    replyToMessageId: "m3",
    text: "Use option B",
    fromPage: undefined,
  });
  await act(async () => picked.root.unmount());
});

it("forgets the page once the user clears its reply from the composer", async () => {
  const cleared = await chat([card("m1", "p-old"), said("m3", "hi")]);
  await cleared.tapOnPage("p-old", "Old plan", "Use option B");
  await act(async () => {
    cleared.sender().composerRef.current?.reset();
    cleared.sender().composerEmptied();
    cleared.sender().composerRef.current?.addReply("something else");
  });
  const sent = await cleared.sent();
  expect(sent).toMatchObject({ text: "something else" });
  expect([sent?.replyToMessageId, sent?.fromPage]).toEqual([undefined, undefined]);

  // Typed after the page's reply, not instead of it, the message still answers the page.
  await cleared.tapOnPage("p-old", "Old plan", "Use option B");
  await act(async () => cleared.sender().composerRef.current?.addReply("now"));
  expect(await cleared.sent()).toMatchObject({ replyToMessageId: "m1", fromPage: true });
  await act(async () => cleared.root.unmount());
});

it("focuses the draft each time Reply is chosen, but not when dismissed", async () => {
  const message = said("m1", "hello");
  const view = await chat([message]);
  try {
    await act(async () => view.sender().replyToMessage(message as never));
    expect(view.focus).toHaveBeenCalledTimes(1);
    await act(async () => view.sender().replyToMessage(message as never));
    expect(view.focus).toHaveBeenCalledTimes(2);
    await act(async () => view.sender().replyToMessage(null));
    expect(view.focus).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => view.root.unmount());
  }
});

it("drops a picked reply and quotes when the bot moves this person to its other chat", async () => {
  const view = await chat([said("m1", "private words"), said("m2", "more")]);
  await act(async () => view.sender().replyToMessage(said("m1", "private words") as never));
  await act(async () => view.sender().addQuote(said("m2", "more") as never, "more"));
  await view.moveChat("bot:bot-1:thread-shared");
  expect(view.sender().replyTarget).toBeNull();
  expect(view.sender().replyQuotes).toEqual([]);
  await act(async () => view.root.unmount());
});

it("stacks picked passages and sends them alone, each with its comment", async () => {
  const view = await chat([said("m1", "first words"), said("m2", "second words")]);
  await act(async () =>
    view.sender().addQuote(said("m1", "first words") as never, "first", "how?"),
  );
  await act(async () => view.sender().addQuote(said("m2", "second words") as never, "second"));
  await act(async () =>
    view.sender().addQuote(said("m1", "first words") as never, "first", "when?"),
  );
  await act(async () => view.sender().setQuoteComment(1, " why? "));
  expect(await view.sent()).toMatchObject({
    text: undefined,
    replyToMessageId: undefined,
    replyQuotes: [
      { messageId: "m1", text: "first", comment: "when?" },
      { messageId: "m2", text: "second", comment: "why?" },
    ],
  });
  await act(async () => view.root.unmount());
});

it("refuses text over the message limit with an alert and keeps the draft", async () => {
  const view = await chat([]);
  try {
    view.sender().composerRef.current?.addReply("a".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH + 1));
    await act(async () => view.sender().send());
    expect(Alert.alert).toHaveBeenCalledWith(
      "Failed to send message",
      "Messages can be up to 100,000 characters.",
    );
    // The draft is still in the composer: nothing was reset or queued.
    expect(view.sender().composerRef.current?.snapshot().promptText).toHaveLength(
      THREAD_MESSAGE_TEXT_MAX_LENGTH + 1,
    );

    view.sender().composerRef.current?.reset();
    view.sender().composerRef.current?.addReply("a".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH));
    expect(await view.sent()).toMatchObject({ text: "a".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH) });
    expect(Alert.alert).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => view.root.unmount());
  }
});

it("keeps a side chat follow-up in its own outbox and thread", async () => {
  const view = await chat([], { botId: "bot-1", threadId: "side" }, "side", "side");
  try {
    view.sender().composerRef.current!.addReply("What about tomorrow?");
    expect(await view.sent()).toMatchObject({
      botId: "bot-1",
      sideThreadId: "side",
      expectedThreadId: "side",
      text: "What about tomorrow?",
    });
    expect(view.payloads[0]).toMatchObject({ originThreadKey: "side" });
  } finally {
    await act(async () => view.root.unmount());
  }
});

it("handles /diagnose as a local action without sending a chat turn", async () => {
  const view = await chat([], { botId: "bot-1", threadId: "current" });
  try {
    vi.mocked(rpc).mockResolvedValueOnce("sample report");
    view.sender().composerRef.current!.addReply("/diagnose");
    await act(async () => view.sender().send());
    expect(view.payloads).toHaveLength(0);
    expect(rpc).toHaveBeenCalledWith(
      "threads/diagnose",
      expect.objectContaining({ botId: "bot-1", expectedThreadId: "current" }),
    );
    expect(Alert.alert).toHaveBeenCalledWith(
      expect.any(String),
      "sample report",
      expect.any(Array),
    );
  } finally {
    await act(async () => view.root.unmount());
  }
});

it("queues the optimistic send synchronously when the outbox scope is already ready", async () => {
  const view = await chat([], { botId: "bot-1", threadId: "chat-1" });
  prepareUnsentSends.mockClear();
  try {
    tryPrepareUnsentSendsSync.mockReturnValueOnce(true);
    view.sender().composerRef.current!.addReply("Instant message");
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = view.sender().send();
      // Optimistic attempt and composer reset happen synchronously before any await settles.
      expect(view.payloads).toHaveLength(1);
      expect(view.sender().composerRef.current!.snapshot().promptText).toBe("");
      await sendPromise;
    });
    expect(prepareUnsentSends).not.toHaveBeenCalled();
  } finally {
    await act(async () => view.root.unmount());
  }
});
