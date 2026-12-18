// @vitest-environment jsdom

import { markRemoteImageLoaded } from "@rakazo/chat-ui/web";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { findTextRanges, revealHandoff } from "./chat-find";
import {
  container,
  DELETED,
  G1,
  G2,
  header,
  loadIcon,
  message,
  renderTranscript,
  scrollRef,
} from "./group-transcript.test-support";

it("expands and collapses a handoff with the saved sender and recipient labels", () => {
  renderTranscript(
    [message("hand", G1, [{ kind: "handoff", fromBotId: G1, toBotId: G2, text: "Your turn" }])],
    {
      members: [],
      bots: [
        { id: G1, name: "G1" },
        { id: G2, name: "G2" },
      ],
      archivedBots: [],
    },
  );
  const handoff = container.querySelector('[data-message-id="hand"]')!;
  const toggle = handoff.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!;
  expect(toggle.textContent).toBe("G1 messaged G2");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  act(() => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(handoff.textContent).toContain("Your turn");
  act(() => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});

it("keeps attachments visible under a collapsed handoff without repeating the sender", () => {
  renderTranscript(
    [
      message("hand", G1, [
        { kind: "handoff", fromBotId: G1, toBotId: G2, text: "Please review" },
        { kind: "file", artifactId: "file", name: "notes.md", mimeType: "text/markdown", size: 32 },
      ]),
    ],
    {
      members: [
        { botId: G1, name: "Sender" },
        { botId: G2, name: "Team" },
      ],
      bots: [],
      archivedBots: [],
    },
  );
  const row = container.querySelector('[data-message-id="hand"]')!;
  expect(header("hand")).toBeNull();
  expect(row.querySelector("[data-handoff-label]")?.textContent).toBe("Sender messaged Team");
  const file = row.querySelector("[data-message-attachment]")!;
  expect(file.textContent).toContain("notes.md");
  expect(file.closest("[data-handoff-body]")).toBeNull();
});

it("shows standalone handoff actions only while open and keeps mixed message actions", () => {
  const handoff = { kind: "handoff", fromBotId: G1, toBotId: G2, text: "Please review" } as const;
  renderTranscript(
    [
      message("hand", G1, [handoff]),
      message("mixed", G1, [{ kind: "text", text: "Done" }, handoff]),
    ],
    { members: [{ botId: G2, name: "Team" }], bots: [], archivedBots: [] },
  );
  const row = container.querySelector('[data-message-id="hand"]')!;
  const toggle = row.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!;
  const actions = '[data-testid="message-hover-rail"]';
  expect(row.querySelector(actions)).toBeNull();
  expect(container.querySelectorAll(actions)).toHaveLength(1);
  act(() => toggle.click());
  expect(row.querySelectorAll(actions)).toHaveLength(1);
  // Like other bot messages, the rail sits beside the bubble and only shows on hover.
  const rail = row.querySelector(actions)!;
  expect(rail.parentElement?.firstElementChild?.textContent).toBe("Please review");
  expect(rail.className).toContain("start-full");
  expect(rail.className).toContain("group-hover/message:opacity-100");
  // The open panel must not clip a rail that extends past a full-width bubble.
  expect(row.querySelector("[data-handoff-body]")?.className).toContain(
    "data-open:overflow-visible",
  );
  act(() => toggle.click());
  expect(row.querySelector(actions)).toBeNull();
  expect(container.querySelectorAll(actions)).toHaveLength(1);
});

it("keeps a leading fence separate from the recipient", () => {
  renderTranscript(
    [
      message("hand", G1, [
        {
          kind: "handoff",
          fromBotId: G1,
          toBotId: G2,
          text: "@Team Bot ```js\nrun()\n```\nRead [details](https://example.com)",
        },
      ]),
    ],
    {
      members: [{ botId: G2, name: "Team Bot" }],
      bots: [{ id: G1, name: "G1" }],
      archivedBots: [],
    },
  );

  const handoff = container.querySelector('[data-message-id="hand"]')!;
  expect(loadIcon).not.toHaveBeenCalled();
  expect(findTextRanges(container, "Read details")).toHaveLength(1);
  const [hit] = findTextRanges(container, "run()");
  expect(hit).toBeDefined();
  act(() => revealHandoff(hit!));
  expect(hit?.toString()).toBe("run()");
  expect(findTextRanges(container, "Read details")).toHaveLength(1);
  expect(handoff.querySelector("pre code")?.textContent?.trim()).toBe("run()");
  expect(handoff.querySelector("p a")?.textContent).toContain("details");
});

it("keeps the next sender header and recognizes mentions across case and roster changes", () => {
  renderTranscript(
    [
      message("only", G1, [
        { kind: "handoff", fromBotId: G1, toBotId: G2, toBotName: "Team", text: "@tEam" },
      ]),
      message("next", G1, [{ kind: "text", text: "Update" }]),
      message("old", G1, [
        {
          kind: "handoff",
          fromBotId: G1,
          toBotId: G2,
          toBotName: "Old Team",
          text: "@OLD Team\n@Alex please check",
        },
      ]),
    ],
    {
      members: [
        { botId: G1, name: "G1" },
        { botId: G2, name: "Team" },
      ],
      bots: [],
      archivedBots: [],
    },
  );
  expect.soft(header("next")).toBe("G1");
  const only = container.querySelector('[data-message-id="only"]')!;
  expect(only.querySelector('[data-testid="message-hover-rail"]')).toBeNull();
  act(() => only.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click());
  const trigger = only.querySelector('[data-slot="collapsible-trigger"]')!;
  expect(trigger.parentElement?.querySelector('[data-testid="message-hover-rail"]')).not.toBeNull();
  expect(only.querySelector('[data-handoff-body] [data-testid="message-hover-rail"]')).toBeNull();
  expect(only.querySelector(".rk-chat-markdown")).toBeNull();
  const old = container.querySelector('[data-message-id="old"]')!;
  expect(findTextRanges(container, "Old Team")).toHaveLength(1);
  act(() => old.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click());
  expect(old.querySelector(".rk-chat-markdown")?.textContent).toBe("@Alex please check");
});

it("finds the saved recipient and reveals a collapsed handoff body when the bot is gone", () => {
  renderTranscript(
    [
      message("hand", G1, [
        {
          kind: "handoff",
          fromBotId: G1,
          toBotId: DELETED,
          toBotName: "Former",
          text: "@Former Review **this** plan [link](https://handoff.example.org)",
        },
      ]),
    ],
    { members: [{ botId: G1, name: "G1" }], bots: [], archivedBots: [] },
  );
  const toggle = container.querySelector('[data-slot="collapsible-trigger"]')!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect.soft(toggle.textContent).toBe("G1 messaged Former");
  expect.soft(findTextRanges(container, "Former")).toHaveLength(1);
  const [hit] = findTextRanges(container, "review this plan");
  expect(hit?.toString()).toBe("Review this plan");
  expect(loadIcon).not.toHaveBeenCalled();
  act(() => revealHandoff(hit!));
  expect(loadIcon).toHaveBeenCalledTimes(1);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
});

it("preserves the whole legacy mention when a bot's current name is shorter", () => {
  renderTranscript(
    [
      message("legacy", G1, [
        { kind: "handoff", fromBotId: G1, toBotId: G2, text: "@Build Reviewer Please check" },
      ]),
    ],
    { members: [{ botId: G2, name: "Build" }], bots: [], archivedBots: [] },
  );
  const toggle = container.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!;
  act(() => toggle.click());
  expect(container.querySelector(".rk-chat-markdown")?.textContent).toBe(
    "@Build Reviewer Please check",
  );
});

function observeHandoffResize() {
  let resized: ((height: number) => void) | undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(
        callback: (entries: { target: Element; contentRect: { height: number } }[]) => void,
      ) {
        resized = (height) =>
          callback([
            {
              contentRect: { height },
              target: container.querySelector('[data-message-id="hand"]')!,
            },
          ]);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  return (height = 100, panelHeight = height) => {
    const panel = container.querySelector("[data-handoff-body]");
    if (panel)
      Object.defineProperty(panel, "offsetHeight", { configurable: true, value: panelHeight });
    act(() => resized?.(height));
  };
}

it("keeps following when an ordinary row grows without a handoff", () => {
  const resize = observeHandoffResize();
  const row = message("hand", G1, [{ kind: "text", text: "Ordinary message" }]);
  const roster = { members: [], bots: [], archivedBots: [] };
  renderTranscript([row], roster);
  Object.defineProperty(scrollRef.current!, "scrollHeight", { value: 900 });
  resize(800);
  expect(
    container.querySelector('[aria-label="Jump to latest"]')?.getAttribute("aria-hidden"),
  ).toBe("true");
  vi.mocked(HTMLElement.prototype.scrollTo).mockClear();
  renderTranscript([row, message("new", G2, [{ kind: "text", text: "Update" }])], roster);
  expect(HTMLElement.prototype.scrollTo).toHaveBeenCalled();
});

it("resumes following when an open handoff shrinks back into view", () => {
  const resize = observeHandoffResize();
  const hand = message("hand", G1, [
    { kind: "handoff", fromBotId: G1, toBotId: G2, text: "Check this" },
  ]);
  const roster = { members: [], bots: [], archivedBots: [] };
  renderTranscript([hand], roster);
  act(() => container.querySelector<HTMLElement>("[data-handoff-label]")!.click());
  Object.defineProperty(scrollRef.current!, "scrollHeight", { configurable: true, value: 900 });
  resize(900);
  const jump = container.querySelector('[aria-label="Jump to latest"]')!;
  expect(jump.getAttribute("aria-hidden")).toBe("false");
  Object.defineProperty(scrollRef.current!, "scrollHeight", { value: 50 });
  vi.mocked(HTMLElement.prototype.scrollTo).mockClear();
  resize(50);
  expect(jump.getAttribute("aria-hidden")).toBe("true");
  expect(HTMLElement.prototype.scrollTo).not.toHaveBeenCalled();
  renderTranscript([hand, message("new", G2, [{ kind: "text", text: "Update" }])], roster);
  expect(HTMLElement.prototype.scrollTo).toHaveBeenCalled();
});

it("pauses follow when an initially fitting handoff grows after its image loads", () => {
  const resize = observeHandoffResize();
  const hand = message("hand", G1, [
    {
      kind: "handoff",
      fromBotId: G1,
      toBotId: G2,
      text: "![plan](https://img.example.org/plan.png)",
    },
  ]);
  const roster = { members: [], bots: [], archivedBots: [] };
  renderTranscript([hand], roster);
  act(() =>
    container.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click(),
  );
  resize();
  act(() => container.querySelector<HTMLButtonElement>("[data-handoff-body] button")!.click());
  expect(container.querySelector("[data-handoff-body] img")?.getAttribute("src")).toBe(
    "https://img.example.org/plan.png",
  );
  Object.defineProperty(scrollRef.current!, "scrollHeight", { value: 900 });
  resize(800);
  vi.mocked(HTMLElement.prototype.scrollTo).mockClear();
  renderTranscript([hand, message("new", G2, [{ kind: "text", text: "Update" }])], roster);
  expect(HTMLElement.prototype.scrollTo).not.toHaveBeenCalled();
});

it("finds unloaded image labels without fetching the image or joining unrelated text", () => {
  const hand = message("hand", G1, [
    {
      kind: "handoff",
      fromBotId: G1,
      toBotId: G2,
      text: "left![workflow](https://cdn.example.org/work.png)right",
    },
  ]);
  renderTranscript([hand], { members: [], bots: [], archivedBots: [] });
  const [hit] = findTextRanges(container, "workflow");
  expect(hit).toBeDefined();
  expect(findTextRanges(container, "cdn.example.org")).toHaveLength(1);
  act(() => revealHandoff(hit!));
  expect(hit?.toString()).toBe("workflow");
  expect(findTextRanges(container, "workflow")).toHaveLength(1);
  expect(findTextRanges(container, "workflowcdn")).toHaveLength(0);
  expect(findTextRanges(container, "orgright")).toHaveLength(0);
  expect(container.querySelector("[data-handoff-body] img")).toBeNull();
});

it("keeps following after sending when an already open handoff resizes", () => {
  const resize = observeHandoffResize();
  const hand = message("hand", G1, [
    { kind: "handoff", fromBotId: G1, toBotId: G2, text: "Check this" },
  ]);
  const roster = { members: [], bots: [], archivedBots: [] };
  renderTranscript([hand], roster);
  act(() =>
    container.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click(),
  );
  Object.defineProperty(scrollRef.current!, "scrollHeight", { configurable: true, value: 900 });
  resize();
  // Sending resumes following. A later image resize is not another disclosure.
  renderTranscript([hand], roster, 1);
  resize(800);
  vi.mocked(HTMLElement.prototype.scrollTo).mockClear();
  renderTranscript(
    [hand, message("sent", G1, [{ kind: "text", text: "Sent" }], { role: "user" })],
    roster,
    1,
  );
  expect(HTMLElement.prototype.scrollTo).toHaveBeenCalled();
});

it("leaves legacy inline tildes in prose and defers media until expanded", () => {
  const src = "https://image.example.org/seen.png";
  markRemoteImageLoaded(src);
  const resize = observeHandoffResize();
  const hand = message("hand", G1, [
    {
      kind: "handoff",
      fromBotId: G1,
      toBotId: G2,
      text: `@Team please compare ~~~ here

Read **this** ![seen](${src}) now and left[![seen](${src})](https://example.org)right`,
    },
  ]);
  const roster = { members: [{ botId: G2, name: "Team" }], bots: [], archivedBots: [] };
  renderTranscript([hand], roster);
  expect.soft(findTextRanges(container, "this now")).toHaveLength(0);
  expect.soft(findTextRanges(container, "leftright")).toHaveLength(0);
  const panel = container.querySelector("[data-handoff-body]")!;
  expect.soft(panel.querySelector("img")).toBeNull();
  act(() =>
    container.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click(),
  );
  expect(panel.querySelector("strong")?.textContent).toBe("this");
  expect(panel.querySelector("img")?.getAttribute("src")).toBe(src);
  expect.soft(findTextRanges(container, "this now")).toHaveLength(0);
  expect.soft(findTextRanges(container, "leftright")).toHaveLength(0);
  Object.defineProperty(scrollRef.current!, "scrollHeight", { configurable: true, value: 900 });
  resize();
  expect(
    container.querySelector('[aria-label="Jump to latest"]')?.getAttribute("aria-hidden"),
  ).toBe("false");
  vi.mocked(HTMLElement.prototype.scrollTo).mockClear();
  renderTranscript([hand, message("new", G2, [{ kind: "text", text: "Update" }])], roster);
  expect(HTMLElement.prototype.scrollTo).not.toHaveBeenCalled();
  act(() =>
    container.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click(),
  );
  Object.defineProperty(scrollRef.current!, "scrollHeight", { value: 0 });
  resize();
  renderTranscript([hand, message("next", G2, [{ kind: "text", text: "Another update" }])], roster);
  expect(HTMLElement.prototype.scrollTo).toHaveBeenCalled();
});

it("finds the destination of a blocked linked image without loading it", () => {
  const hand = message("hand", G1, [
    {
      kind: "handoff",
      fromBotId: G1,
      toBotId: G2,
      text: "[![diagram](https://images.example.org/diagram.png)](https://docs.example.org/guide)",
    },
  ]);
  renderTranscript([hand], { members: [], bots: [], archivedBots: [] });
  const [hit] = findTextRanges(container, "docs.example.org");
  expect(hit).toBeDefined();
  expect(container.querySelector("[data-handoff-body] img")).toBeNull();
  act(() => revealHandoff(hit!));
  expect(hit?.toString()).toBe("docs.example.org");
  expect(container.querySelector("[data-handoff-body] img")).toBeNull();
});

it("finds the fallback text of an unsupported image before opening a handoff", () => {
  const hand = message("hand", G1, [
    {
      kind: "handoff",
      fromBotId: G1,
      toBotId: G2,
      text: "See ![deployment diagram](./diagram.png) here",
    },
  ]);
  renderTranscript([hand], { members: [{ botId: G2, name: "Team" }], bots: [], archivedBots: [] });
  const [hit] = findTextRanges(container, "deployment diagram");
  expect(hit).toBeDefined();
  act(() => revealHandoff(hit!));
  expect(hit?.toString()).toBe("deployment diagram");
  expect(container.querySelector("[data-handoff-body] img")).toBeNull();
});

it("finds the literal fallback of an oversized equation before opening a handoff", () => {
  const text = `$${"x+".repeat(2100)}oversizedneedle$`;
  renderTranscript([message("math", G1, [{ kind: "handoff", fromBotId: G1, toBotId: G2, text }])], {
    members: [],
    bots: [],
    archivedBots: [],
  });
  const [hit] = findTextRanges(container, "oversizedneedle");
  expect(hit).toBeDefined();
  act(() => revealHandoff(hit!));
  expect(hit?.toString()).toBe("oversizedneedle");
});

it("finds the visible fallback of failed handoff math and diagrams", async () => {
  const text = "$\\unknownmathcommand{x}$\n\n```mermaid\ninvaliddiagramtext\n```";
  renderTranscript(
    [message("failed", G1, [{ kind: "handoff", fromBotId: G1, toBotId: G2, text }])],
    { members: [], bots: [], archivedBots: [] },
  );
  await vi.waitFor(
    async () => {
      await act(async () => {});
      expect(container.textContent).toContain("invaliddiagramtext");
      expect(container.textContent).toContain("unknownmathcommand");
    },
    { timeout: 5000 },
  );
  expect(findTextRanges(container, "unknownmathcommand")).toHaveLength(1);
  expect(findTextRanges(container, "invaliddiagramtext")).toHaveLength(1);
});

it("finds a handoff page title without selecting hidden math source", () => {
  renderTranscript(
    [
      message("page", G1, [
        {
          kind: "handoff",
          fromBotId: G1,
          toBotId: G2,
          text: "Before $\\frac{1}{2}$ after [Report](page:page_1)",
        },
      ]),
    ],
    { members: [{ botId: G2, name: "Team" }], bots: [], archivedBots: [] },
  );
  expect.soft(findTextRanges(container, "frac")).toHaveLength(0);
  expect.soft(findTextRanges(container, "Before after")).toHaveLength(0);
  expect(findTextRanges(container, "Before")).toHaveLength(1);
  const [hit] = findTextRanges(container, "Report");
  expect(hit).toBeDefined();
  act(() => revealHandoff(hit!));
  expect(findTextRanges(container, "Report")).toHaveLength(1);
});

it("keeps literal handoff markup searchable as text and never creates HTML elements from it", () => {
  const snippet = "<aside>Check the release</aside>";
  renderTranscript(
    [message("html", G1, [{ kind: "handoff", fromBotId: G1, toBotId: G2, text: snippet }])],
    { members: [], bots: [], archivedBots: [] },
  );
  const [hit] = findTextRanges(container, snippet);
  expect(hit).toBeDefined();
  act(() => revealHandoff(hit!));
  expect(hit?.toString()).toBe(snippet);
  expect(container.querySelector("[data-handoff-body] aside")).toBeNull();
});

it("mounts a closed desktop handoff table only while searching", () => {
  const rows = Array.from({ length: 100 }, (_, i) => `| row-${i} |`);
  const hand = message("table", G1, [
    {
      kind: "handoff",
      fromBotId: G1,
      toBotId: G2,
      text: ["| Name |", "| --- |", ...rows].join("\n"),
    },
  ]);
  const roster = { members: [], bots: [], archivedBots: [] };
  renderTranscript([hand], roster, 0, false);
  expect(container.querySelector("table")).toBeNull();
  renderTranscript([hand], roster, 0, true);
  expect(findTextRanges(container, "row-99")).toHaveLength(1);
  renderTranscript([hand], roster, 0, false);
  expect(container.querySelector("table")).toBeNull();
  act(() => container.querySelector<HTMLElement>("[data-handoff-label]")!.click());
  expect(container.querySelectorAll("tbody tr")).toHaveLength(100);
});

it("finds and reveals a handoff table cell beyond the first ten rows", () => {
  const rows = Array.from({ length: 11 }, (_, i) => `| entry-${i + 1} |`);
  renderTranscript(
    [
      message("table", G1, [
        {
          kind: "handoff",
          fromBotId: G1,
          toBotId: G2,
          text: ["| Name |", "| --- |", ...rows].join("\n"),
        },
      ]),
    ],
    { members: [], bots: [], archivedBots: [] },
    0,
    "browser",
  );
  const [hit] = findTextRanges(container, "entry-11");
  expect(hit?.startContainer.parentElement?.tagName).toBe("TD");
  act(() => revealHandoff(hit!));
  expect(hit?.toString()).toBe("entry-11");
  const table = container.querySelector<HTMLTableElement>("[data-handoff-body] table")!;
  expect(table.querySelectorAll("tbody tr")).toHaveLength(11);
  expect(table.tHead?.rows[0]?.cells[1]?.textContent).toBe("Name");
  expect(findTextRanges(container, "Name")).toHaveLength(1);
  const sort = table.querySelector<HTMLButtonElement>("th button")!;
  act(() => sort.click());
  expect(sort.closest("th")?.getAttribute("aria-sort")).toBe("ascending");
  expect(findTextRanges(container, "entry-11")).toHaveLength(1);
  const scrollRegion = table.closest<HTMLElement>("section[aria-label]")!;
  expect(scrollRegion).toBeTruthy();
  expect(scrollRegion.tabIndex).toBe(0);
  scrollRegion.focus();
  expect(document.activeElement).toBe(scrollRegion);
});

it("keeps the visible link label and its search range when revealing a handoff", () => {
  renderTranscript(
    [
      message("link", G1, [
        {
          kind: "handoff",
          fromBotId: G1,
          toBotId: G2,
          text: "See https://docs.example.org/guide/abcdefghijklmnopqrstuvwxyz/hiddenSuffix?privateQuery=1",
        },
      ]),
    ],
    { members: [{ botId: G2, name: "Team" }], bots: [], archivedBots: [] },
  );
  function expectHiddenUrlPartsExcluded() {
    for (const part of ["https://", "hiddenSuffix", "privateQuery"]) {
      expect(findTextRanges(container, part), part).toHaveLength(0);
    }
  }
  expectHiddenUrlPartsExcluded();
  const [hit] = findTextRanges(container, "docs.example.org/guide");
  expect(hit).toBeDefined();
  expect(loadIcon).not.toHaveBeenCalled();
  act(() => revealHandoff(hit!));
  expectHiddenUrlPartsExcluded();
  expect(hit?.toString()).toBe("docs.example.org/guide");
  expect(loadIcon).toHaveBeenCalledOnce();
});

it("preserves a scoped package that starts with the recipient's name", () => {
  renderTranscript(
    [
      message("package", G1, [
        {
          kind: "handoff",
          fromBotId: G1,
          toBotId: G2,
          toBotName: "Team",
          text: "@team/tools needs an update",
        },
      ]),
    ],
    { members: [{ botId: G2, name: "Team" }], bots: [], archivedBots: [] },
  );
  act(() =>
    container.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click(),
  );
  expect(container.querySelector(".rk-chat-markdown")?.textContent).toBe(
    "@team/tools needs an update",
  );
});

it.each([false, true])(
  "keeps up with late growth outside an active handoff read (jump=%s)",
  (jump) => {
    const resize = observeHandoffResize();
    const hand = message("hand", G1, [
      { kind: "handoff", fromBotId: G1, toBotId: G2, text: "Check this" },
    ]);
    const roster = { members: [], bots: [], archivedBots: [] };
    renderTranscript([hand], roster);
    act(() => container.querySelector<HTMLElement>("[data-handoff-label]")!.click());
    resize();
    Object.defineProperty(scrollRef.current!, "scrollHeight", { configurable: true, value: 900 });
    if (jump) {
      resize(900);
      act(() =>
        container.querySelector<HTMLButtonElement>('[aria-label="Jump to latest"]')!.click(),
      );
    }
    Object.defineProperty(scrollRef.current!, "scrollHeight", { value: 1200 });
    vi.mocked(HTMLElement.prototype.scrollTo).mockClear();
    resize(1200, jump ? 1200 : 100);
    if (jump)
      expect(HTMLElement.prototype.scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ top: 1200 }),
      );
    renderTranscript([hand, message("new", G2, [{ kind: "text", text: "Update" }])], roster);
    expect(HTMLElement.prototype.scrollTo).toHaveBeenCalled();
  },
);

it("finds a rendered symbol in closed handoff math without indexing TeX annotations", async () => {
  renderTranscript(
    [
      message("symbol", G1, [
        { kind: "handoff", fromBotId: G1, toBotId: G2, text: "$\\beta+x$ follows" },
      ]),
    ],
    { members: [], bots: [], archivedBots: [] },
  );
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(findTextRanges(container, "β")).toHaveLength(1);
  expect(findTextRanges(container, "beta")).toHaveLength(0);
  expect(findTextRanges(container, "x follows")).toHaveLength(1);
  const [hit] = findTextRanges(container, "β");
  act(() => revealHandoff(hit!));
  expect(hit?.toString()).toBe("β");
  expect(findTextRanges(container, "beta")).toHaveLength(0);
});
