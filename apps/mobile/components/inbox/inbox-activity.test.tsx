// @vitest-environment jsdom
import type { ReactNode } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Pressable: ({
    children,
    accessibilityLabel,
  }: {
    children: ReactNode;
    accessibilityLabel: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../lib/native/native", () => ({ useThemedStyles: () => ({}) }));
vi.mock("../../lib/inbox/activity", () => ({ formatActivityRelativeTime: () => "" }));
// Which waiting runs the chats confirm are still stopped on an open question.
const openRuns = vi.hoisted(() => ({ ids: new Set<string>(["ask"]) }));
vi.mock("../../lib/inbox/open-decisions", () => ({
  // Every run is read; the ones in `openRuns` still hold an open question.
  useOpenDecisions: (runs: { runId: string }[]) => ({
    decisions: runs
      .filter((run) => openRuns.ids.has(run.runId))
      .map((run) => ({ run, messageId: "m", text: "q" })),
    settled: new Set(runs.map((run) => run.runId)),
    unreadable: new Set(),
    checking: false,
  }),
}));
vi.mock("@rakazo/i18n/activity", () => ({
  activityPreview: () => "",
  runStatusLabel: (status: string) => status,
}));
vi.mock("./inbox-styles", () => ({ createInboxStyles: () => ({}) }));
vi.mock("../bots/bot-avatar", () => ({ BotAvatar: () => <i /> }));
vi.mock("../bots/group-avatar", () => ({ GroupAvatar: () => <i /> }));
vi.mock("./inbox-rows", () => ({
  FALLBACK_COLOR: "orange",
  SectionToggle: ({ title, collapsed }: { title: string; collapsed: boolean }) => (
    <button type="button" aria-label={`${collapsed ? "Expand" : "Collapse"} ${title}`} />
  ),
  ConversationRow: ({ title, actions }: { title: string; actions?: string[] }) => (
    <p data-actions={actions?.join(" ")}>{title}</p>
  ),
  ChatSwipe: ({ rowKey, children }: { rowKey: string; children: ReactNode }) => (
    <section data-swipe={rowKey}>{children}</section>
  ),
}));

import { ActivitySection } from "./inbox-activity";

it("opens Needs attention and folds Working and Unread until the user opens them", () => {
  const markup = renderToStaticMarkup(
    createElement(ActivitySection, {
      activity: {
        active: [
          { runId: "ask", botId: "marketing", botName: "Marketing", status: "waiting_input" },
          { runId: "work", botId: "research", botName: "Research", status: "running" },
        ] as never,
        recent: [],
      },
      status: "loaded",
      bots: [
        { id: "marketing", name: "Marketing", status: "waiting_input" },
        { id: "research", name: "Research", status: "running" },
        { id: "writer", name: "Writer", status: "idle", unread: true },
      ] as never,
      groups: [],
      toggledSections: new Set(["activity:unread"]),
      onToggleSection: () => undefined,
      openChat: () => undefined,
    }),
  );
  expect(markup).toContain('aria-label="Collapse Needs attention"');
  expect(markup).toContain('aria-label="Expand Working"');
  expect(markup).toContain('aria-label="Collapse Unread"');
  expect(markup).toContain("Marketing");
  expect(markup).not.toContain("Research");
  expect(markup).toContain("Writer");
});

it("leaves out a run still marked waiting once its chat has moved past the question", () => {
  openRuns.ids = new Set();
  const markup = renderToStaticMarkup(
    createElement(ActivitySection, {
      activity: {
        active: [
          { runId: "stale", botId: "web", botName: "Web", status: "waiting_input" },
        ] as never,
        recent: [],
      },
      status: "loaded",
      bots: [{ id: "web", name: "Web", status: "waiting_input" }] as never,
      groups: [],
      toggledSections: new Set<string>(),
      onToggleSection: () => undefined,
      openChat: () => undefined,
    }),
  );
  openRuns.ids = new Set(["ask"]);
  expect(markup).not.toContain("Needs attention");
  expect(markup).not.toContain("Web");
});

it("offers the inbox swipe actions on activity rows and leaves out archived chats", () => {
  const markup = renderToStaticMarkup(
    createElement(ActivitySection, {
      activity: {
        active: [],
        recent: [
          { runId: "a", botId: "marketing", botName: "Marketing", status: "completed" },
          { runId: "b", botId: "archived", botName: "Archived", status: "completed" },
        ] as never,
      },
      status: "loaded",
      bots: [{ id: "marketing", name: "Marketing", status: "idle" }] as never,
      groups: [],
      toggledSections: new Set<string>(),
      onToggleSection: () => undefined,
      openChat: () => undefined,
      swipe: {
        botAction: () => undefined,
        groupAction: () => undefined,
        sections: [],
        onOrganize: () => undefined,
        onEditSection: () => undefined,
      },
    }),
  );
  expect(markup).toContain(
    '<section data-swipe="activity:bot:marketing"><p data-actions="unread archive pin">Marketing</p></section>',
  );
  expect(markup).not.toContain("Archived");
});

it.each([
  ["loading", ""],
  ["loaded", "No runs yet"],
  ["failed", "Could not load activity"],
] as const)("says why nothing is listed once the inbox is gone (%s)", (status, text) => {
  const markup = renderToStaticMarkup(
    createElement(ActivitySection, {
      activity: { active: [], recent: [] },
      status,
      bots: [],
      groups: [],
      toggledSections: new Set<string>(),
      onToggleSection: () => undefined,
      openChat: () => undefined,
    }),
  );
  expect(markup.replace(/<[^>]+>/g, "")).toBe(text);
});
