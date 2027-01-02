// @vitest-environment ctrl-dom

import type { MailLabelDto, MailThreadDetailDto, MailThreadSummaryDto } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  notifications: { subscribe: vi.fn() },
  bots: {
    list: vi.fn(),
    emailAddress: vi.fn(),
    emailAddresses: vi.fn(),
    claimEmailAddress: vi.fn(),
  },
  mail: {
    mailboxes: vi.fn(),
    threads: vi.fn(),
    thread: vi.fn(),
    setThreadState: vi.fn(),
    send: vi.fn(),
    labels: { list: vi.fn(), setOnThread: vi.fn() },
  },
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => null,
}));
vi.mock("../../components/WindowChrome", () => ({ WindowChrome: () => null }));

import { MailPage } from "./Mail";

const labelA: MailLabelDto = {
  id: "label-a",
  mailboxId: "mailbox-1",
  name: "Alpha",
  color: null,
  createdAt: "2026-12-01T10:00:00.000Z",
};
const labelB: MailLabelDto = { ...labelA, id: "label-b", name: "Beta" };

function conversation(id: string, subject: string): MailThreadSummaryDto {
  return {
    id,
    mailboxId: "mailbox-1",
    subject,
    snippet: "Numbers attached",
    fromAddress: "sender@example.com",
    fromName: "Sender",
    participants: ["sender@example.com"],
    lastMessageId: `message-${id}`,
    lastMessageAt: "2026-12-01T10:00:00.000Z",
    messageCount: 1,
    unread: false,
    archived: false,
    hasSent: false,
    hasAttachments: false,
    labelIds: [],
  };
}
const first = conversation("thread-1", "Quarterly report");
const second = conversation("thread-2", "Yearly plan");

function opened(summary: MailThreadSummaryDto, labels: MailLabelDto[]): MailThreadDetailDto {
  return {
    id: summary.id,
    mailboxId: summary.mailboxId,
    subject: summary.subject,
    labels,
    messages: [
      {
        id: summary.lastMessageId,
        threadId: summary.id,
        mailboxId: summary.mailboxId,
        messageId: `<${summary.id}@example.com>`,
        references: [],
        fromAddress: summary.fromAddress,
        fromName: summary.fromName,
        to: ["bot@example.com"],
        cc: [],
        subject: summary.subject,
        text: "Numbers attached.",
        sent: false,
        verified: true,
        readAt: "2026-12-01T10:05:00.000Z",
        archivedAt: null,
        receivedAt: summary.lastMessageAt,
        attachments: [],
        labelIds: labels.map((label) => label.id),
      },
    ],
  };
}

/** Query results reach components on a timer. */
async function settle() {
  await act(async () => {
    await flush();
  });
}

let client: QueryClient;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.notifications.subscribe.mockReset().mockResolvedValue({
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
  });
  api.bots.list.mockReset().mockResolvedValue([]);
  api.bots.emailAddress.mockReset().mockResolvedValue(null);
  api.bots.emailAddresses.mockReset().mockResolvedValue(null);
  api.bots.claimEmailAddress.mockReset().mockResolvedValue({ address: "helper@bots.test" });
  api.mail.mailboxes.mockReset().mockResolvedValue([
    {
      id: "mailbox-1",
      provider: "bot",
      address: "bot@example.com",
      displayName: "Reports",
      unreadCount: 0,
    },
  ]);
  api.mail.labels.list.mockReset().mockResolvedValue([labelA, labelB]);
  api.mail.threads.mockReset().mockResolvedValue({ threads: [first, second] });
  api.mail.thread
    .mockReset()
    .mockImplementation(async ({ threadId }: { threadId: string }) =>
      opened(threadId === first.id ? first : second, []),
    );
  api.mail.labels.setOnThread.mockReset();
  api.mail.setThreadState.mockReset().mockResolvedValue(undefined);
  api.mail.send.mockReset().mockResolvedValue({});
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

async function renderMail(waitForThreads = true) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <MailPage />
        </QueryClientProvider>
      </MemoryRouter>,
    ),
  );
  if (waitForThreads) await onScreen(() => container.querySelector("li"));
}

/** Waits inside `act` until something is on screen. */
async function onScreen(find: () => Element | null) {
  await act(async () => {
    await vi.waitFor(() => expect(find()).not.toBeNull());
  });
}

async function click(find: () => Element | null | undefined) {
  const element = find();
  if (!element) throw new Error("Nothing to click");
  await act(async () => (element as HTMLElement).click());
}

async function openConversation(subject: string) {
  await onScreen(() => container.querySelector("li"));
  await click(() =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("li > button")).find((button) =>
      button.textContent?.includes(subject),
    ),
  );
  // The conversation is on screen once its header actions are.
  await onScreen(() => container.querySelector('button[aria-label="Labels"]'));
}

async function openLabels() {
  await click(() => container.querySelector('button[aria-label="Labels"]'));
  await onScreen(popover);
}

function popover() {
  return document.querySelector<HTMLElement>('[data-slot="popover-content"]');
}

/** Puts text in an input or textarea the way typing does. */
function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = Object.getPrototypeOf(field) as object;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

/** The checkbox a person ticks for a label in the open Labels popover. */
function checkbox(name: string) {
  const text = Array.from(popover()!.querySelectorAll("label")).find(
    (node) => node.textContent === name,
  );
  return text!.parentElement!.querySelector<HTMLElement>('[role="checkbox"]')!;
}

async function tick(name: string) {
  await click(() => checkbox(name));
}

/** Answers a label change with the labels it named, once `saving` lets it through. */
function labelChangesWaitFor(saving: Deferred<void>) {
  api.mail.labels.setOnThread.mockImplementation(async (input: { labelIds: string[] }) => {
    await saving.promise;
    return input.labelIds.map((id) => [labelA, labelB].find((label) => label.id === id));
  });
}

/** No read of a conversation answers from now on, so only a save can change what is shown. */
function conversationsStopAnswering() {
  api.mail.thread.mockImplementation(() => new Promise(() => {}));
}

const labelsSent = () => api.mail.labels.setOnThread.mock.calls.map(([input]) => input.labelIds);

it("sends every saved label with the next one ticked before the conversation reads again", async () => {
  const saving = deferred<void>();
  labelChangesWaitFor(saving);
  await renderMail();
  await openConversation(first.subject);
  await openLabels();
  conversationsStopAnswering();

  await tick("Alpha");
  await act(async () => saving.resolve());
  await settle();
  await tick("Beta");

  expect(labelsSent()).toEqual([["label-a"], ["label-a", "label-b"]]);
});

it("holds the label checkboxes while a change saves, so a click in between is not dropped", async () => {
  const saving = deferred<void>();
  labelChangesWaitFor(saving);
  await renderMail();
  await openConversation(first.subject);
  await openLabels();

  await tick("Alpha");
  expect(checkbox("Alpha").getAttribute("aria-disabled")).toBe("true");
  expect(checkbox("Beta").getAttribute("aria-disabled")).toBe("true");

  // The popover stays open, and a click on a held checkbox sends nothing.
  expect(popover()).not.toBeNull();
  await tick("Beta");
  expect(labelsSent()).toEqual([["label-a"]]);

  await act(async () => saving.resolve());
  await settle();
  expect(checkbox("Alpha").getAttribute("aria-disabled")).toBeNull();
  expect(checkbox("Beta").getAttribute("aria-disabled")).toBeNull();
});

it("keeps a saved label change with the conversation it was made on", async () => {
  const saving = deferred<void>();
  labelChangesWaitFor(saving);
  await renderMail();
  await openConversation(first.subject);
  await openLabels();
  await tick("Alpha");
  await click(() => container.querySelector('button[aria-label="Back"]'));
  await openConversation(second.subject);
  conversationsStopAnswering();

  await act(async () => saving.resolve());
  await settle();
  await openLabels();
  expect(checkbox("Alpha").getAttribute("aria-checked")).toBe("false");

  await click(() => container.querySelector('button[aria-label="Back"]'));
  await openConversation(first.subject);
  expect(container.querySelector("main")?.textContent).toContain("Alpha");
});

/** Holds every conversation state change until the test lets it through. */
function stateChangesWaitFor(saving: Deferred<void>) {
  api.mail.setThreadState.mockImplementation(() => saving.promise);
}

const stateChangesSent = () => api.mail.setThreadState.mock.calls.map(([input]) => input);

function rowButton(subject: string, label: string) {
  return Array.from(container.querySelectorAll("li"))
    .find((row) => row.textContent?.includes(subject))
    ?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}

async function press(key: string) {
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

/** Opens an unread conversation, whose read receipt then stays saving. */
async function openUnread() {
  api.mail.threads.mockResolvedValue({ threads: [{ ...first, unread: true }, second] });
  stateChangesWaitFor(deferred<void>());
  await renderMail();
  await openConversation(first.subject);
}

const readThenArchived = (threadId: string) => [
  expect.objectContaining({ threadId: first.id, read: true }),
  expect.objectContaining({ threadId, archived: true }),
];

it("archives an open conversation with e while its read receipt is still saving", async () => {
  await openUnread();

  await press("e");

  expect(stateChangesSent()).toEqual(readThenArchived(first.id));
});

it("leaves other conversations alone when e is pressed on one that could not load", async () => {
  api.mail.threads
    .mockResolvedValueOnce({ threads: [{ ...first, unread: true }, second] })
    .mockResolvedValue({ threads: [second] });
  api.mail.thread.mockRejectedValue(new Error("offline"));
  await renderMail();
  await click(() => container.querySelector("li > button"));
  await act(() => client.invalidateQueries());
  await settle();

  await press("e");

  expect(stateChangesSent().filter((input) => input.archived)).toEqual([]);
});

it("archives an open conversation from its header while its read receipt is still saving", async () => {
  await openUnread();

  await click(() => container.querySelector('main button[aria-label="Archive"]'));

  expect(stateChangesSent()).toEqual(readThenArchived(first.id));
});

it("archives another conversation from the list while a read receipt is still saving", async () => {
  await openUnread();
  await click(() => container.querySelector('button[aria-label="Back"]'));
  await onScreen(() => container.querySelector("li"));

  await click(() => rowButton(second.subject, "Archive"));

  expect(stateChangesSent()).toEqual(readThenArchived(second.id));
});

it("marks the next opened conversation read while the last one's read receipt is still saving", async () => {
  api.mail.threads.mockResolvedValue({
    threads: [
      { ...first, unread: true },
      { ...second, unread: true },
    ],
  });
  stateChangesWaitFor(deferred<void>());
  await renderMail();
  await openConversation(first.subject);
  await click(() => container.querySelector('button[aria-label="Back"]'));

  await openConversation(second.subject);

  expect(stateChangesSent()).toEqual([
    expect.objectContaining({ threadId: first.id, read: true }),
    expect.objectContaining({ threadId: second.id, read: true }),
  ]);
});

it("sends Mark as unread only after the opened conversation's read receipt is answered", async () => {
  const receipt = deferred<void>();
  api.mail.threads.mockResolvedValue({ threads: [{ ...first, unread: true }, second] });
  stateChangesWaitFor(receipt);
  await renderMail();
  await openConversation(first.subject);
  api.mail.setThreadState.mockResolvedValue(undefined);

  await click(() => container.querySelector('main button[aria-label="Mark as unread"]'));
  await settle();
  expect(stateChangesSent()).toHaveLength(1);

  await act(async () => receipt.resolve());
  await settle();
  expect(stateChangesSent()).toEqual([
    expect.objectContaining({ threadId: first.id, read: true }),
    expect.objectContaining({ threadId: first.id, read: false }),
  ]);
});

it("sends a reopened conversation's read receipt only after its Mark as unread is answered", async () => {
  await renderMail();
  api.mail.threads.mockResolvedValue({ threads: [{ ...first, unread: true }, second] });
  await openConversation(first.subject);
  const unreading = deferred<void>();
  stateChangesWaitFor(unreading);
  await click(() => container.querySelector('main button[aria-label="Mark as unread"]'));
  await click(() => container.querySelector('button[aria-label="Back"]'));
  await act(async () => void client.invalidateQueries());
  await settle();

  await openConversation(first.subject);
  expect(stateChangesSent()).toHaveLength(1);

  await act(async () => unreading.resolve());
  await settle();
  expect(stateChangesSent()).toEqual([
    expect.objectContaining({ threadId: first.id, read: false }),
    expect.objectContaining({ threadId: first.id, read: true }),
  ]);
});

it("sends a read toggle on one conversation while another's read receipt is still saving", async () => {
  api.mail.threads.mockResolvedValue({ threads: [{ ...first, unread: true }, second] });
  stateChangesWaitFor(deferred<void>());
  await renderMail();
  await openConversation(first.subject);
  await click(() => container.querySelector('button[aria-label="Back"]'));

  await openConversation(second.subject);
  await click(() => container.querySelector('main button[aria-label="Mark as unread"]'));

  expect(stateChangesSent()).toEqual([
    expect.objectContaining({ threadId: first.id, read: true }),
    expect.objectContaining({ threadId: second.id, read: false }),
  ]);
});

it("sends one read receipt when the open conversation is picked again before it is answered", async () => {
  api.mail.threads.mockResolvedValue({ threads: [{ ...first, unread: true }, second] });
  const receipt = deferred<void>();
  stateChangesWaitFor(receipt);
  await renderMail();
  await click(() => container.querySelector('button[aria-label="Split view"]'));

  await openConversation(first.subject);
  await openConversation(first.subject);
  await act(async () => receipt.resolve());
  await settle();

  expect(stateChangesSent()).toEqual([expect.objectContaining({ threadId: first.id, read: true })]);
});

it("marks a newer reply read when its open conversation is picked again", async () => {
  api.mail.threads.mockResolvedValue({ threads: [{ ...first, unread: true }, second] });
  const receipt = deferred<void>();
  stateChangesWaitFor(receipt);
  await renderMail();
  await click(() => container.querySelector('button[aria-label="Split view"]'));
  await openConversation(first.subject);

  const replied = { ...first, unread: true, lastMessageId: "message-reply" };
  api.mail.threads.mockResolvedValue({ threads: [replied, second] });
  await act(async () => void client.invalidateQueries());
  await settle();
  await openConversation(first.subject);

  await act(async () => receipt.resolve());
  await settle();
  expect(stateChangesSent()).toEqual([
    expect.objectContaining({ threadId: first.id, throughMessageId: first.lastMessageId }),
    expect.objectContaining({ threadId: first.id, throughMessageId: "message-reply" }),
  ]);
});

it("holds the list's archive buttons while an archive saves, so a click in between is not dropped", async () => {
  const saving = deferred<void>();
  stateChangesWaitFor(saving);
  await renderMail();

  await click(() => rowButton(first.subject, "Archive"));
  expect(rowButton(second.subject, "Archive")?.disabled).toBe(true);

  await act(async () => saving.resolve());
  await settle();
  expect(rowButton(second.subject, "Archive")?.disabled).toBe(false);
});

it("stays on a conversation when e is pressed while its archive is still saving", async () => {
  stateChangesWaitFor(deferred<void>());
  await renderMail();
  await openConversation(second.subject);
  await click(() => container.querySelector('main button[aria-label="Archive"]'));

  await press("e");

  expect(api.mail.setThreadState).toHaveBeenCalledTimes(1);
  expect(container.querySelector('button[aria-label="Back"]')).not.toBeNull();
});

it("offers an inline email claim CTA when no bot mailboxes exist", async () => {
  api.mail.mailboxes.mockResolvedValue([]);
  api.bots.list.mockResolvedValue([
    { id: "archived", name: "Archived", archivedAt: "2026-01-01T00:00:00Z" },
    { id: "other", name: "Other", archivedAt: null, ownerId: "another-user" },
    { id: "bot-1", name: "Helper", archivedAt: null },
  ]);
  api.bots.emailAddresses.mockResolvedValue({ domain: "bots.test", addresses: [] });

  await renderMail(false);
  const findCta = () =>
    Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Give a bot an email address",
    ) ?? null;
  await onScreen(findCta);
  await click(findCta);

  const findClaim = () =>
    Array.from(document.body.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Claim",
    ) ?? null;
  await onScreen(findClaim);
  await click(findClaim);

  expect(api.bots.claimEmailAddress).toHaveBeenCalledWith({ botId: "bot-1", name: "helper" });
});

it("sends to the address inside a pasted name and address", async () => {
  await renderMail();
  await click(() => container.querySelector('button[aria-label="Compose"]'));
  await onScreen(() => document.body.querySelector('input[placeholder="name@example.com"]'));
  const fill = (index: number, value: string) =>
    typeInto(
      document.body.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
        '[role="dialog"] input, [role="dialog"] textarea',
      )[index]!,
      value,
    );
  act(() => {
    fill(0, 'Jane Doe <jane@example.com>, "Smith, Bo" <bo@example.com>');
    fill(1, "sam@example.com ana@example.com");
    fill(2, "Plan");
    fill(3, "Draft attached.");
  });
  await act(async () =>
    document.body.querySelector<HTMLFormElement>('[role="dialog"] form')!.requestSubmit(),
  );

  expect(api.mail.send).toHaveBeenCalledWith({
    mailboxId: "mailbox-1",
    to: ["jane@example.com", "bo@example.com"],
    cc: ["sam@example.com", "ana@example.com"],
    subject: "Plan",
    text: "Draft attached.",
  });
});

it("keeps reply text typed while the reply is sending", async () => {
  const held = deferred<unknown>();
  api.mail.send.mockReturnValueOnce(held.promise);
  await renderMail();
  await openConversation(first.subject);
  const box = () => container.querySelector("textarea")!;
  const type = (value: string) => act(() => typeInto(box(), value));
  const send = () => act(async () => box().form!.requestSubmit());

  type("See you then.");
  await send();
  type("See you then. One more thing");
  await act(async () => held.resolve({}));
  await settle();
  expect(box().value).toBe("See you then. One more thing");

  await send();
  await settle();
  expect(box().value).toBe("");
});

it("keeps the open mailbox through reorder and clears its label and reader on removal", async () => {
  const reports = {
    id: "mailbox-1",
    provider: "bot",
    address: "bot@example.com",
    displayName: "Reports",
    unreadCount: 0,
  };
  const other = { ...reports, id: "mailbox-2", displayName: "Other", address: "other@example.com" };
  api.mail.mailboxes.mockResolvedValue([reports, other]);
  api.mail.labels.list.mockImplementation(async ({ mailboxId }) =>
    mailboxId === reports.id ? [labelA] : [],
  );
  api.mail.threads.mockImplementation(async ({ mailboxId }) => ({
    threads: mailboxId === reports.id ? [{ ...first, labelIds: [labelA.id] }] : [],
  }));
  await renderMail();
  await click(() =>
    Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Alpha",
    ),
  );
  await openConversation(first.subject);

  async function refresh(mailboxes: (typeof reports)[]) {
    api.mail.mailboxes.mockResolvedValue(mailboxes);
    await act(async () => {
      await client.invalidateQueries();
      await flush();
    });
    await settle();
  }

  await refresh([other, reports]);
  expect.soft(api.mail.threads.mock.lastCall![0].mailboxId).toBe(reports.id);
  expect.soft(api.mail.threads.mock.lastCall![0].labelId).toBe(labelA.id);
  expect.soft(container.querySelector("main")?.textContent).toContain(first.subject);

  await refresh([other]);
  expect(api.mail.threads.mock.lastCall![0].mailboxId).toBe(other.id);
  expect.soft(api.mail.threads.mock.lastCall![0].labelId).toBeUndefined();
  expect(container.querySelector("main")?.textContent ?? "").not.toContain(first.subject);
});

it("keeps older pages through a live refresh and starts each list again from the newest page", async () => {
  const older = conversation("thread-3", "Older budget");
  const archived = conversation("thread-4", "Archived note");
  api.mail.threads.mockImplementation(async ({ folder, cursor }) =>
    folder === "archived"
      ? { threads: [archived], nextCursor: null }
      : cursor
        ? // The list moved between the two reads, so the older page repeats a row.
          { threads: [second, older], nextCursor: null }
        : { threads: [first, second], nextCursor: "page-2" },
  );
  const button = (label: string) =>
    Array.from(container.querySelectorAll("button")).find((node) => node.textContent === label);
  const subjects = () =>
    Array.from(container.querySelectorAll("li")).map(
      (row) =>
        [first, second, older, archived].find((item) => row.textContent?.includes(item.subject))
          ?.subject,
    );
  await renderMail();
  await click(() => button("Load more"));
  await settle();
  expect(subjects()).toEqual([first.subject, second.subject, older.subject]);
  expect(button("Load more")).toBeUndefined();

  await act(async () => void client.invalidateQueries());
  await settle();
  expect(subjects()).toEqual([first.subject, second.subject, older.subject]);

  // The keyboard reaches a row on an older page.
  for (const key of ["j", "j", "e"]) await press(key);
  expect(stateChangesSent()).toEqual([
    expect.objectContaining({ threadId: older.id, archived: true }),
  ]);
  await settle();

  await click(() => button("Archived"));
  await settle();
  expect(subjects()).toEqual([archived.subject]);
  await click(() => button("Inbox"));
  await settle();
  expect(subjects()).toEqual([first.subject, second.subject]);
  expect(api.mail.threads.mock.lastCall![0]).toEqual({ mailboxId: "mailbox-1", folder: "inbox" });
});

it("keeps the conversations on screen when an older page fails to load", async () => {
  api.mail.threads.mockImplementation(async ({ cursor }) => {
    if (cursor) throw new Error("offline");
    return { threads: [first, second], nextCursor: "page-2" };
  });
  await renderMail();
  const loadMore = () => container.querySelector<HTMLButtonElement>('[aria-label="Load more"]');
  await click(loadMore);
  await settle();

  expect(container.querySelectorAll("li")).toHaveLength(2);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  expect(loadMore()?.disabled).toBe(false);
});

it("keeps older pages on screen while a search loads, then starts the list again", async () => {
  const older = conversation("thread-3", "Older budget");
  const searching = deferred<{ threads: MailThreadSummaryDto[]; nextCursor: null }>();
  api.mail.threads.mockImplementation(async ({ search, cursor }) =>
    search
      ? searching.promise
      : cursor
        ? { threads: [older], nextCursor: null }
        : { threads: [first, second], nextCursor: "page-2" },
  );
  const rows = () => container.querySelectorAll("li").length;
  const searchFor = async (text: string) => {
    const field = container.querySelector<HTMLInputElement>("input")!;
    await act(async () => typeInto(field, text));
    await settle();
  };
  await renderMail();
  await click(() => container.querySelector('[aria-label="Load more"]'));
  await settle();

  await searchFor("bud");
  await searchFor("budget");
  expect(api.mail.threads.mock.lastCall![0]).toMatchObject({ search: "budget" });
  expect(rows()).toBe(3);

  await act(async () => searching.resolve({ threads: [older], nextCursor: null }));
  await settle();
  expect(rows()).toBe(1);

  await searchFor("");
  expect(rows()).toBe(2);
});

it("archives the open conversation from an older page with e while it is still loading", async () => {
  const older = conversation("thread-3", "Older budget");
  api.mail.threads.mockImplementation(async ({ cursor }) =>
    cursor
      ? { threads: [older], nextCursor: null }
      : { threads: [first, second], nextCursor: "page-2" },
  );
  conversationsStopAnswering();
  await renderMail();
  await click(() => container.querySelector('button[aria-label="Split view"]'));
  await click(() => container.querySelector('[aria-label="Load more"]'));
  await settle();
  await click(() => container.querySelector("li:last-child > button"));
  await press("k");

  await press("e");

  expect(stateChangesSent()).toEqual([
    expect.objectContaining({ threadId: older.id, archived: true }),
  ]);
});

it("keeps an unlinked mailbox readable while hiding compose and reply", async () => {
  api.mail.mailboxes.mockResolvedValue([
    {
      id: "mailbox-1",
      provider: "bot",
      address: null,
      displayName: "Reports",
      unreadCount: 1,
    },
  ]);
  await renderMail();
  expect(container.textContent).toContain("No active address");
  expect(container.querySelector('[data-testid="mail-compose-button"]')).toBeNull();

  await openConversation(first.subject);
  expect(container.querySelector("main")?.textContent).toContain(first.subject);
  expect(container.querySelector("textarea")).toBeNull();
});
