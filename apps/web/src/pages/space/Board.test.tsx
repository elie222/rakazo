// @vitest-environment jsdom

import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import { toast } from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  notifications: { subscribe: vi.fn() },
  bots: { list: vi.fn() },
  tickets: {
    list: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
    comment: vi.fn(),
    comments: vi.fn(),
  },
  ticketFields: { create: vi.fn(), update: vi.fn(), remove: vi.fn() },
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => null,
}));
vi.mock("../../lib/locale/relative-time", () => ({ formatRelativeTime: () => "5m ago" }));
vi.mock("../../components/WindowChrome", () => ({ WindowChrome: () => null }));
vi.mock("@rakazo/chat-ui/web", () => ({
  ChatMarkdown: ({ children }: { children?: ReactNode }) => (
    <div data-testid="chat-markdown">{children}</div>
  ),
}));
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const actual = await importOriginal<typeof UiWeb>();
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ...actual,
    Button: (props: ComponentProps<"button">) => <button {...props} />,
    Dialog: ({
      children,
      disablePointerDismissal,
      onOpenChange,
    }: {
      children?: ReactNode;
      disablePointerDismissal?: boolean;
      onOpenChange: (open: boolean) => void;
    }) => (
      <div>
        {children}
        <button
          type="button"
          aria-label="Dialog backdrop"
          onClick={() => {
            if (!disablePointerDismissal) onOpenChange(false);
          }}
        />
        <button type="button" aria-label="Close" onClick={() => onOpenChange(false)} />
      </div>
    ),
    DialogContent: Container,
    DialogHeader: Container,
    DialogTitle: Container,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
    toast: { error: vi.fn() },
  };
});

import { BoardPage } from "./Board";

/** Query results reach components on a timer, real or fake. */
async function settle() {
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await flush();
  });
}

function bot(id: string, name: string) {
  return { id, name };
}

function ticket(
  title: string,
  id: string,
  status = "todo",
  ref = "RAK-1",
  assigneeBotId: string | null = null,
  description: string | null = null,
) {
  return {
    id,
    boardId: "board-1",
    spaceId: "space-1",
    number: 1,
    ref,
    title,
    description,
    status,
    priority: "normal",
    assigneeBotId,
    createdByBotId: null,
    createdByUserId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    completedAt: null,
    archivedAt: null,
    fields: {},
  };
}

let client: QueryClient;
beforeEach(() => {
  // Retry and reconnect waits are jittered; pin them to their unjittered values.
  vi.spyOn(Math, "random").mockReturnValue(0);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

async function renderBoard(
  stream?: AsyncIterable<{ type: "board" }>,
  refusal?: unknown,
  entry = "/app/board",
) {
  api.notifications.subscribe.mockReset();
  api.notifications.subscribe.mockResolvedValue(
    stream ?? {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
    },
  );
  if (refusal) api.notifications.subscribe.mockRejectedValueOnce(refusal);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>
          <BoardPage />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  // Let query results reach the screen.
  await settle();
  return {
    container,
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

it.each(["/app/board", "/app/board?view=table"])(
  "shows loading until the first ticket list confirms %s is empty",
  async (entry) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
    const firstList = deferred<{ tickets: ReturnType<typeof ticket>[] }>();
    api.tickets.list.mockReset().mockReturnValue(firstList.promise);
    const page = await renderBoard(undefined, undefined, entry);
    try {
      expect(page.container.textContent).not.toContain("No tasks yet");
      expect(page.container.querySelector('[role="status"][aria-label="Loading"]')).not.toBeNull();

      await act(async () => firstList.resolve({ tickets: [] }));
      await settle();
      expect(page.container.querySelector('[data-slot="spinner"]')).toBeNull();
      expect(page.container.textContent).toContain("No tasks yet");
    } finally {
      await page.cleanup();
      vi.unstubAllGlobals();
    }
  },
);

it("does not show loading or an empty board after the first ticket list fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockReset().mockRejectedValue(new Error("Tickets unavailable"));
  const page = await renderBoard();
  try {
    expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Tickets unavailable",
    );
    expect(page.container.querySelector('[data-slot="spinner"]')).toBeNull();
    expect(page.container.textContent).not.toContain("No tasks yet");
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("renders status columns and opens a ticket with comments", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockResolvedValue({
    tickets: [ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1", "Details")],
  });
  api.tickets.comments.mockResolvedValue([
    {
      id: "comment-1",
      body: "Ready",
      authorName: "Board tester",
      createdAt: "2026-10-10T10:00:00Z",
    },
    { id: "comment-2", body: "Reviewed", authorName: "Helper", createdAt: "2026-10-10T10:01:00Z" },
  ]);
  const page = await renderBoard();
  try {
    expect(
      Array.from(page.container.querySelectorAll("h2")).map((node) => node.textContent),
    ).toEqual(["To do", "In progress", "In review", "Blocked", "Done", "Won't do"]);
    await act(async () =>
      (
        page.container.querySelector('[data-testid="board-card-ticket-1"]') as HTMLButtonElement
      ).click(),
    );
    await settle();
    expect(page.container.querySelector('[data-testid="ticket-description"]')?.textContent).toBe(
      "Details",
    );
    expect(page.container.querySelector('[data-testid="ticket-comments"]')?.textContent).toContain(
      "Ready",
    );
    const comments = page.container.querySelector('[data-testid="ticket-comments"]')!;
    expect(comments.textContent).toContain("Board tester");
    expect(comments.textContent).toContain("Helper");
    expect(Array.from(comments.querySelectorAll("time")).map((node) => node.textContent)).toEqual([
      "5m ago",
      "5m ago",
    ]);
    const submitButtons = page.container.querySelectorAll('button[type="submit"]');
    expect(Array.from(submitButtons).map((node) => node.textContent)).toEqual(["Comment"]);
    expect(api.tickets.comments).toHaveBeenCalledWith({ ticketId: "ticket-1" }, expect.anything());
  } finally {
    await page.cleanup();
  }
});

it("returns a dragged ticket to its column when the status change fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockResolvedValue({
    tickets: [ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1")],
  });
  const moving = deferred();
  api.tickets.comments.mockReset().mockResolvedValue([]);
  api.tickets.update.mockReset().mockReturnValue(moving.promise);
  const page = await renderBoard();
  try {
    const card = () => page.container.querySelector('[data-testid="board-card-ticket-1"]')!;
    const done = page.container.querySelector('[aria-labelledby="board-column-done"]')!;
    const data = new Map<string, string>();
    const dataTransfer = {
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type),
    };
    const dragEvent = (type: string) =>
      Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer });

    await act(async () => card().dispatchEvent(dragEvent("dragstart")));
    await act(async () => done.dispatchEvent(dragEvent("drop")));
    expect(api.tickets.update).toHaveBeenCalledExactlyOnceWith({
      id: "ticket-1",
      status: "done",
    });
    expect(card().closest("section")).toBe(done);
    await act(async () => (card() as HTMLButtonElement).click());
    const status = page.container.querySelector<HTMLButtonElement>('[id$="-status"]')!;
    expect(status.textContent).toBe("Done");
    expect(status.disabled).toBe(true);

    await act(async () => moving.reject(new TypeError("Failed to fetch")));
    expect(card().closest("section")?.getAttribute("aria-labelledby")).toBe("board-column-todo");
    expect(status.textContent).toBe("To do");
    expect(status.disabled).toBe(false);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not reach the server");
    expect(page.container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("creates a ticket without a status picker", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockResolvedValue({ tickets: [] });
  api.tickets.create.mockResolvedValue({});
  const page = await renderBoard();
  try {
    expect(page.container.textContent).toContain("No tasks yet");
    await act(async () =>
      Array.from(page.container.querySelectorAll("button"))
        .find((button) => button.textContent === "New task")!
        .click(),
    );
    expect(
      Array.from(page.container.querySelectorAll("label")).map((label) => label.textContent),
    ).not.toContain("Status");
    const input = page.container.querySelector<HTMLInputElement>('input[id$="-title"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Launch",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      page.container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(api.tickets.create).toHaveBeenCalledWith({
      title: "Launch",
      description: "",
      assigneeBotId: "bot-1",
      priority: "normal",
    });
  } finally {
    await page.cleanup();
  }
});

function liveStream() {
  let pending: Deferred<IteratorResult<{ type: "board" }>> | undefined;
  return {
    stream: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          pending = deferred();
          return pending.promise;
        },
      }),
    },
    event: () => pending?.resolve({ done: false, value: { type: "board" } }),
    end: () => pending?.resolve({ done: true, value: undefined }),
    error: () => pending?.reject(new Error("Disconnected")),
  };
}

it("saves only edits and refreshes comments for the open ticket", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper"), bot("bot-2", "Other")]);
  api.tickets.list.mockResolvedValue({
    tickets: [ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1", "Details")],
  });
  api.tickets.comments.mockReset().mockResolvedValue([{ id: "comment-1", body: "Ready" }]);
  api.tickets.update.mockReset().mockResolvedValue({});
  const live = liveStream();
  const page = await renderBoard(live.stream);
  try {
    await act(async () =>
      (
        page.container.querySelector('[data-testid="board-card-ticket-1"]') as HTMLButtonElement
      ).click(),
    );
    await settle();
    const description = page.container.querySelector<HTMLTextAreaElement>(
      '[data-testid="ticket-description"]',
    )!;
    async function editDescription(value: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          description,
          value,
        );
        description.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await editDescription("Draft details");
    api.tickets.comments.mockResolvedValue([{ id: "comment-2", body: "Bot progress" }]);
    api.tickets.list.mockResolvedValue({
      tickets: [ticket("Ship", "ticket-1", "doing", "RAK-1", "bot-2", "Bot updated the details")],
    });
    await act(async () => live.event());
    await settle();
    expect(page.container.querySelector('[data-testid="ticket-comments"]')?.textContent).toContain(
      "Bot progress",
    );
    expect(description.value).toBe("Draft details");
    await editDescription("Details");
    expect(description.value).toBe("Bot updated the details");

    const input = page.container.querySelector<HTMLInputElement>('input[id$="-title"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Ship today",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      page.container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(api.tickets.update).toHaveBeenCalledWith({ id: "ticket-1", title: "Ship today" });
  } finally {
    await page.cleanup();
  }
});

it.each(["end", "error"] as const)(
  "reconnects after subscription %s and stops on unmount",
  async (failure) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
    api.tickets.list.mockReset().mockResolvedValue({ tickets: [] });
    const live = liveStream();
    const page = await renderBoard(live.stream);
    try {
      const reconnected = liveStream();
      api.notifications.subscribe.mockResolvedValue(reconnected.stream);
      await act(async () => live[failure]());
      const calls = api.tickets.list.mock.calls.length;
      api.tickets.list.mockResolvedValue({ tickets: [ticket("After reconnect", "ticket-1")] });
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(api.notifications.subscribe).toHaveBeenCalledTimes(2);
      await act(async () => reconnected.event());
      await settle();
      expect(api.tickets.list).toHaveBeenCalledTimes(calls + 1);
      await act(async () => {
        await vi.waitFor(() => expect(page.container.textContent).toContain("After reconnect"));
      });
      await act(async () => reconnected.end());
      await page.cleanup();
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(api.notifications.subscribe).toHaveBeenCalledTimes(2);
      expect(api.notifications.subscribe.mock.calls[1]![1].signal.aborted).toBe(true);
    } finally {
      if (page.container.isConnected) await page.cleanup();
      vi.useRealTimers();
    }
  },
);

it.each([
  [403, 1],
  [404, 1],
  [503, 2],
])("after a %i subscribing, reconnect attempts total %i", async (status, attempts) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  api.bots.list.mockResolvedValue([]);
  api.tickets.list.mockReset().mockResolvedValue({ tickets: [] });
  const page = await renderBoard(undefined, Object.assign(new Error("Refused"), { status }));
  try {
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(api.notifications.subscribe).toHaveBeenCalledTimes(attempts);
    const alert = page.container.querySelector('[role="alert"]');
    if (attempts === 1) expect(alert?.textContent).toContain("Live task updates are unavailable.");
    else expect(alert).toBeNull();
  } finally {
    await page.cleanup();
    vi.useRealTimers();
  }
});

it("renders the back control as a plain link", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([]);
  api.tickets.list.mockResolvedValue({ tickets: [] });
  const page = await renderBoard();
  try {
    const back = page.container.querySelector('a[href="/app"]');
    if (!back) throw new Error("Missing back link");
    expect(back.hasAttribute("type")).toBe(false);
    expect(back.hasAttribute("role")).toBe(false);
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("reopens with cached tickets and refreshes them in the background", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockReset().mockResolvedValue({ tickets: [ticket("Cached", "ticket-1")] });
  const first = await renderBoard();
  expect(first.container.textContent).toContain("Cached");
  await first.cleanup();
  await client.invalidateQueries();

  let finish: Deferred<{ tickets: ReturnType<typeof ticket>[] }> | undefined;
  api.tickets.list.mockImplementation(() => {
    finish = deferred();
    return finish.promise;
  });
  const page = await renderBoard();
  try {
    // Painted from the cache while the refresh is still out.
    expect(page.container.textContent).toContain("Cached");
    expect(page.container.querySelector('[data-slot="spinner"]')).toBeNull();
    expect(page.container.textContent).not.toContain("No tasks yet");
    await act(async () => finish?.resolve({ tickets: [ticket("Fresh", "ticket-1")] }));
    await act(async () => {
      await vi.waitFor(() => expect(page.container.textContent).toContain("Fresh"));
    });
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

async function openTicketAndTypeComment(page: { container: HTMLElement }, text: string) {
  await act(async () =>
    (
      page.container.querySelector('[data-testid="board-card-ticket-1"]') as HTMLButtonElement
    ).click(),
  );
  await settle();
  const box = page.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return box;
}

async function openTicketAndComment(page: { container: HTMLElement }, text: string) {
  const box = await openTicketAndTypeComment(page, text);
  const form = box.closest("form")!;
  await act(async () =>
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}

function commentsText(page: { container: HTMLElement }) {
  return page.container.querySelector('[data-testid="ticket-comments"]')?.textContent ?? "";
}

it("shows every comment when one is posted before the first read lands", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockResolvedValue({
    tickets: [ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1")],
  });
  const posted = { id: "comment-2", body: "New note", createdAt: "2026-10-10T10:01:00Z" };
  const earlier = { id: "comment-1", body: "Ready", createdAt: "2026-10-10T10:00:00Z" };
  // The first read never answers; the read after posting has both.
  api.tickets.comments
    .mockReset()
    .mockImplementationOnce(() => new Promise(() => undefined))
    .mockResolvedValue([earlier, posted]);
  api.tickets.comment.mockReset().mockResolvedValue(posted);
  const page = await renderBoard();
  try {
    await openTicketAndComment(page, "New note");
    await settle();
    await vi.waitFor(() => {
      expect(commentsText(page)).toContain("Ready");
      expect(commentsText(page)).toContain("New note");
    });
  } finally {
    await page.cleanup();
  }
});

it("does not repeat a posted comment a refresh already brought", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockResolvedValue({
    tickets: [ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1")],
  });
  const earlier = { id: "comment-1", body: "Ready", createdAt: "2026-10-10T10:00:00Z" };
  const posted = { id: "comment-2", body: "New note", createdAt: "2026-10-10T10:01:00Z" };
  api.tickets.comments.mockReset().mockResolvedValue([earlier]);
  let answerPost!: Deferred<typeof posted>;
  api.tickets.comment.mockReset().mockImplementation(() => {
    answerPost = deferred();
    return answerPost.promise;
  });
  const live = liveStream();
  const page = await renderBoard(live.stream);
  try {
    await openTicketAndComment(page, "New note");
    // A live refresh lands with the new comment before the post answers.
    api.tickets.comments.mockResolvedValue([earlier, posted]);
    await act(async () => live.event());
    await settle();
    expect(commentsText(page)).toContain("New note");
    // Every later read hangs, so only the post's own write can change the list now.
    api.tickets.comments.mockImplementation(() => new Promise(() => undefined));
    await act(async () => answerPost.resolve(posted));
    await settle();
    expect(commentsText(page).split("New note")).toHaveLength(2);
  } finally {
    await page.cleanup();
  }
});

async function openNewTicket(page: { container: HTMLElement }, title: string) {
  await act(async () =>
    Array.from(page.container.querySelectorAll("button"))
      .find((button) => button.textContent === "New task")!
      .click(),
  );
  const input = page.container.querySelector<HTMLInputElement>('input[id$="-title"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, title);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const form = page.container.querySelector("form")!;
  return {
    submit: () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    create: () =>
      Array.from(page.container.querySelectorAll("button")).find(
        (button) => button.textContent === "Create",
      ),
  };
}

it("keeps an unsaved title when the new ticket dialog backdrop is clicked", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockResolvedValue({ tickets: [] });
  const page = await renderBoard();
  try {
    await openNewTicket(page, "Launch");
    await act(async () =>
      page.container.querySelector<HTMLButtonElement>('[aria-label="Dialog backdrop"]')!.click(),
    );
    expect(page.container.querySelector<HTMLInputElement>('input[id$="-title"]')?.value).toBe(
      "Launch",
    );
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("keeps an unsaved comment when the existing ticket dialog backdrop is clicked", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockResolvedValue({
    tickets: [ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1")],
  });
  api.tickets.comments.mockReset().mockResolvedValue([]);
  const page = await renderBoard();
  try {
    await openTicketAndTypeComment(page, "A draft comment");
    await act(async () =>
      page.container.querySelector<HTMLButtonElement>('[aria-label="Dialog backdrop"]')!.click(),
    );
    expect(
      page.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')?.value,
    ).toBe("A draft comment");
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("creates one ticket when submitted twice, holds the form meanwhile, then lists it and closes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockReset().mockResolvedValue({ tickets: [] });
  const creating = deferred<object>();
  api.tickets.create.mockReset().mockReturnValue(creating.promise);
  const page = await renderBoard();
  try {
    const form = await openNewTicket(page, "Launch");
    await act(async () => {
      form.submit();
      form.submit();
    });
    expect(api.tickets.create).toHaveBeenCalledTimes(1);
    expect(form.create()?.disabled).toBe(true);

    const reads = api.tickets.list.mock.calls.length;
    api.tickets.list.mockResolvedValue({ tickets: [ticket("Launch", "ticket-1")] });
    await act(async () => creating.resolve({}));
    await settle();
    expect(api.tickets.list).toHaveBeenCalledTimes(reads + 1);
    expect(form.create()).toBeUndefined();
    expect(page.container.querySelector('[data-testid="board-card-ticket-1"]')).not.toBeNull();
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("shows why a ticket was not saved and offers the form again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockReset().mockResolvedValue({ tickets: [] });
  api.tickets.create.mockReset().mockRejectedValue(new TypeError("Failed to fetch"));
  const page = await renderBoard();
  try {
    const form = await openNewTicket(page, "Launch");
    await act(async () => form.submit());
    await settle();
    expect(page.container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not reach the server",
    );
    expect(form.create()?.disabled).toBe(false);
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("closes a saved ticket even when the board cannot be read again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockReset().mockResolvedValue({ tickets: [] });
  api.tickets.create.mockReset().mockResolvedValue({});
  const page = await renderBoard();
  try {
    const form = await openNewTicket(page, "Launch");
    api.tickets.list.mockRejectedValue(new TypeError("Failed to fetch"));
    await act(async () => form.submit());
    await settle();
    // Left open with an error, a second Create would add the ticket twice.
    expect(form.create()).toBeUndefined();
    expect(api.tickets.create).toHaveBeenCalledTimes(1);
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

async function selectHighPriority(container: HTMLElement) {
  const priority = container.querySelector<HTMLButtonElement>('[id$="-priority"]')!;
  await act(async () => priority.click());
  const high = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
    (option) => option.textContent === "High",
  )!;
  await act(async () => high.click());
  return priority;
}

it("keeps a live ticket update when an older save response has the same timestamp", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  const original = ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1");
  const saved = { ...original, priority: "high" };
  const liveTicket = { ...saved, title: "Ship today", status: "doing" };
  const response = deferred<typeof saved>();
  api.tickets.list.mockReset().mockResolvedValue({ tickets: [original] });
  api.tickets.comments.mockReset().mockResolvedValue([]);
  api.tickets.update.mockReset().mockReturnValue(response.promise);
  const live = liveStream();
  const page = await renderBoard(live.stream);
  try {
    const card = () =>
      page.container.querySelector<HTMLButtonElement>('[data-testid="board-card-ticket-1"]')!;
    await act(async () => card().click());
    const priority = await selectHighPriority(page.container);

    api.tickets.list.mockResolvedValue({ tickets: [liveTicket] });
    await act(async () => live.event());
    await settle();
    expect(card().textContent).toContain("Ship today");

    api.tickets.list.mockRejectedValue(new TypeError("Failed to fetch"));
    await act(async () => response.resolve(saved));
    await settle();
    expect(priority.disabled).toBe(false);
    expect(card().textContent).toContain("Ship today");
    expect(card().closest("section")?.getAttribute("aria-labelledby")).toBe("board-column-doing");
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("keeps the ticket dialog open when a status change moves it out of Open tasks", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  const original = ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1");
  const done = { ...original, status: "done" };
  api.tickets.list.mockReset().mockResolvedValue({ tickets: [original] });
  api.tickets.comments.mockReset().mockResolvedValue([]);
  api.tickets.update.mockReset().mockImplementation(async () => {
    api.tickets.list.mockResolvedValue({ tickets: [] });
    return done;
  });
  const page = await renderBoard(undefined, undefined, "/app/board?tickets=open");
  try {
    await openTicketAndTypeComment(page, "A draft comment");
    const status = page.container.querySelector<HTMLButtonElement>('[id$="-status"]')!;
    await act(async () => status.click());
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent === "Done",
    )!;
    await act(async () => option.click());
    await settle();

    expect(api.tickets.update).toHaveBeenCalledExactlyOnceWith({ id: "ticket-1", status: "done" });
    expect(page.container.querySelector('[data-testid="board-card-ticket-1"]')).toBeNull();
    expect(page.container.querySelector('[id$="-status"]')?.textContent).toBe("Done");
    expect(
      page.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')?.value,
    ).toBe("A draft comment");
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("reports a failed dropdown save after the ticket dialog closes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(toast.error).mockClear();
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  const original = ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1");
  const response = deferred();
  api.tickets.list.mockReset().mockResolvedValue({ tickets: [original] });
  api.tickets.comments.mockReset().mockResolvedValue([]);
  api.tickets.update.mockReset().mockReturnValue(response.promise);
  const page = await renderBoard();
  try {
    const card = page.container.querySelector<HTMLButtonElement>(
      '[data-testid="board-card-ticket-1"]',
    )!;
    await act(async () => card.click());
    await selectHighPriority(page.container);
    const close = page.container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    await act(async () => close.click());
    expect(page.container.querySelector('[id$="-priority"]')).toBeNull();

    await act(async () => response.reject(new TypeError("Failed to fetch")));
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not reach the server");
    expect(card.textContent).not.toContain("High");
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("clears an earlier comment error before saving a dropdown choice", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  const original = ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1");
  const updated = { ...original, priority: "high" };
  api.tickets.list.mockReset().mockResolvedValue({ tickets: [original] });
  api.tickets.comments.mockReset().mockResolvedValue([]);
  api.tickets.comment.mockReset().mockRejectedValue(new TypeError("Failed to fetch"));
  api.tickets.update.mockReset().mockImplementation(async () => {
    api.tickets.list.mockResolvedValue({ tickets: [updated] });
    return updated;
  });
  const page = await renderBoard();
  try {
    await openTicketAndComment(page, "A draft comment");
    expect(page.container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not reach the server",
    );

    const priority = await selectHighPriority(page.container);
    await settle();

    expect(api.tickets.update).toHaveBeenCalledExactlyOnceWith({
      id: "ticket-1",
      priority: "high",
    });
    expect(priority.textContent).toBe("High");
    expect(page.container.querySelector('[role="alert"]')).toBeNull();
    expect(
      page.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')?.value,
    ).toBe("A draft comment");
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("holds the comment box while a comment posts, and says when it fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockReset().mockResolvedValue({
    tickets: [ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1")],
  });
  api.tickets.comments.mockReset().mockResolvedValue([]);
  const posting = deferred<object>();
  api.tickets.comment.mockReset().mockReturnValue(posting.promise);
  const page = await renderBoard();
  try {
    await openTicketAndComment(page, "New note");
    const box = page.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    const post = () =>
      Array.from(page.container.querySelectorAll("button")).find(
        (button) => button.textContent === "Comment",
      );
    expect(post()?.disabled).toBe(true);
    await act(async () =>
      box!.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(api.tickets.comment).toHaveBeenCalledTimes(1);

    await act(async () => posting.reject(new TypeError("Failed to fetch")));
    await settle();
    expect(page.container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not reach the server",
    );
    expect(post()?.disabled).toBe(false);
    expect(box?.value).toBe("New note");
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("keeps a comment typed while the last one posts, then clears an unchanged box", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockReset().mockResolvedValue({
    tickets: [ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1")],
  });
  api.tickets.comments.mockReset().mockResolvedValue([]);
  const posted = { id: "comment-1", body: "", authorName: "Board tester", createdAt: "" };
  let posting!: Deferred<typeof posted>;
  api.tickets.comment.mockReset().mockImplementation(() => {
    posting = deferred();
    return posting.promise;
  });
  const page = await renderBoard();
  try {
    const box = await openTicketAndTypeComment(page, "First note");
    await act(async () =>
      box.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(api.tickets.comment).toHaveBeenCalledExactlyOnceWith({
      ticketId: "ticket-1",
      body: "First note",
    });

    // The next comment is typed while the first is still in flight.
    async function retype(value: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          box,
          value,
        );
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await retype("Second note, already here");
    api.tickets.comments.mockResolvedValue([{ ...posted, body: "First note" }]);
    await act(async () =>
      posting.resolve({ ...posted, body: "First note", createdAt: "2026-10-10T10:01:00Z" }),
    );
    await settle();
    expect(box.value).toBe("Second note, already here");

    // A box still holding exactly what was sent empties when the post lands.
    await act(async () =>
      box.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(api.tickets.comment).toHaveBeenCalledTimes(2);
    expect(api.tickets.comment).toHaveBeenLastCalledWith({
      ticketId: "ticket-1",
      body: "Second note, already here",
    });
    api.tickets.comments.mockResolvedValue([
      { ...posted, body: "First note" },
      { ...posted, id: "comment-2", body: "Second note, already here" },
    ]);
    await act(async () =>
      posting.resolve({
        ...posted,
        id: "comment-2",
        body: "Second note, already here",
        createdAt: "2026-10-10T10:02:00Z",
      }),
    );
    await settle();
    expect(commentsText(page)).toContain("Second note, already here");
    expect(box.value).toBe("");
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

function field(id: string, name: string, type = "text", extra: object = {}) {
  return { id, boardId: "board-1", name, type, required: false, choices: [], ...extra };
}

function setValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function dragEvent(type: string, data: Map<string, string>) {
  const dataTransfer = {
    setData: (key: string, value: string) => data.set(key, value),
    getData: (key: string) => data.get(key),
  };
  return Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer });
}

it("stacks the board into lanes and moves a dropped card into its lane", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  const withFields = (id: string, status: string, fields: Record<string, string>) => ({
    ...ticket(id, id, status),
    fields,
  });
  api.tickets.list.mockReset().mockResolvedValue({
    fields: [
      field("project", "Project", "text", { choices: ["Apollo", "Zephyr"] }),
      field("customer", "Customer"),
    ],
    tickets: [
      withFields("t1", "todo", { project: "Apollo", customer: "Acme" }),
      withFields("t2", "doing", { project: "Apollo", customer: "Acme" }),
      withFields("t3", "todo", { project: "Zephyr" }),
      withFields("t4", "todo", {}),
    ],
  });
  api.tickets.update.mockReset().mockResolvedValue({});
  const page = await renderBoard(undefined, undefined, "/app/board?lanes=project,gone,customer");
  try {
    const lanes = () => Array.from(page.container.querySelectorAll("h2"));
    expect(lanes().map((node) => node.textContent)).toEqual([
      "Apollo / Acme2",
      "Zephyr / No Customer1",
      "No Project / No Customer1",
    ]);

    const data = new Map<string, string>();
    const card = page.container.querySelector('[data-testid="board-card-t3"]')!;
    const doingInFirstLane = page.container.querySelector(
      '[aria-labelledby="board-column-lane-0-doing"]',
    )!;
    await act(async () => card.dispatchEvent(dragEvent("dragstart", data)));
    await act(async () => doingInFirstLane.dispatchEvent(dragEvent("drop", data)));
    expect(api.tickets.update).toHaveBeenCalledExactlyOnceWith({
      id: "t3",
      status: "doing",
      fields: { project: "Apollo", customer: "Acme" },
    });

    const toggle = lanes()[0]!.querySelector("button")!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(
      page.container.querySelector('[aria-labelledby="board-column-lane-0-doing"]'),
    ).toBeNull();
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("saves a field value when it is committed and keeps a required one filled", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockReset().mockResolvedValue({
    fields: [field("size", "Size", "number", { required: true }), field("notes", "Notes")],
    tickets: [{ ...ticket("Ship", "t1"), fields: { size: 3 } }],
  });
  api.tickets.comments.mockReset().mockResolvedValue([]);
  api.tickets.update.mockReset().mockResolvedValue({});
  const page = await renderBoard();
  try {
    await act(async () =>
      page.container.querySelector<HTMLButtonElement>('[data-testid="board-card-t1"]')!.click(),
    );
    const input = (name: string) =>
      page.container.querySelector<HTMLInputElement>(`input[id$="-field-${name}"]`)!;

    await act(async () => {
      input("size").focus();
      setValue(input("size"), "");
      input("size").blur();
    });
    expect(api.tickets.update).not.toHaveBeenCalled();
    expect(input("size").value).toBe("3");

    await act(async () => {
      input("notes").focus();
      setValue(input("notes"), "Waiting on legal");
      input("notes").blur();
    });
    expect(api.tickets.update).toHaveBeenCalledExactlyOnceWith({
      id: "t1",
      fields: { notes: "Waiting on legal" },
    });
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("holds Create until every required field has a value", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockReset().mockResolvedValue({
    fields: [field("size", "Size", "number", { required: true })],
    tickets: [],
  });
  api.tickets.create.mockReset().mockResolvedValue({});
  const page = await renderBoard();
  try {
    await act(async () =>
      Array.from(page.container.querySelectorAll("button"))
        .find((button) => button.textContent === "New task")!
        .click(),
    );
    await act(async () => setValue(page.container.querySelector('input[id$="-title"]')!, "Launch"));
    const create = () =>
      Array.from(page.container.querySelectorAll("button")).find(
        (button) => button.textContent === "Create",
      )!;
    expect(create().disabled).toBe(true);

    await act(async () => setValue(page.container.querySelector('input[id$="-field-size"]')!, "5"));
    expect(create().disabled).toBe(false);
    await act(async () =>
      page.container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(api.tickets.create).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Launch", fields: { size: 5 } }),
    );
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

describe("board fields", () => {
  async function addRequiredField(page: Awaited<ReturnType<typeof renderBoard>>) {
    const press = async (label: string) =>
      act(async () =>
        Array.from(page.container.querySelectorAll("button"))
          .find((button) => button.textContent === label || button.ariaLabel === label)!
          .click(),
      );
    await press("Fields");
    await press("Add field");
    await act(async () => setValue(page.container.querySelector('input[id$="-name"]')!, "Size"));
    await act(async () => page.container.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    return { press, defaultInput: () => page.container.querySelector('input[id$="-default"]') };
  }

  it("asks for a value for existing tickets before adding a required field", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
    api.tickets.list.mockReset().mockResolvedValue({
      fields: [],
      tickets: [ticket("Ship", "t1")],
    });
    api.ticketFields.create.mockReset().mockResolvedValue({});
    const page = await renderBoard();
    try {
      const { press, defaultInput } = await addRequiredField(page);
      const save = () =>
        Array.from(page.container.querySelectorAll("button")).find(
          (button) => button.textContent === "Add field" && button.type === "submit",
        )!;
      expect(save().disabled).toBe(true);
      await act(async () => setValue(defaultInput() as HTMLInputElement, "Medium"));
      await press("Add field");
      expect(api.ticketFields.create).toHaveBeenCalledExactlyOnceWith({
        name: "Size",
        type: "text",
        required: true,
        defaultValue: "Medium",
      });
    } finally {
      await page.cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("asks for that value when the board has tickets this view does not list", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
    api.tickets.list.mockReset().mockResolvedValue({ fields: [], tickets: [] });
    api.ticketFields.create
      .mockReset()
      .mockRejectedValue(
        Object.assign(new Error("Needs a default"), { code: "ticket_field.default_required" }),
      );
    const page = await renderBoard();
    try {
      const { press, defaultInput } = await addRequiredField(page);
      expect(defaultInput()).toBeNull();
      await press("Add field");
      await settle();
      expect(defaultInput()).not.toBeNull();
      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      await page.cleanup();
      vi.unstubAllGlobals();
    }
  });
});
