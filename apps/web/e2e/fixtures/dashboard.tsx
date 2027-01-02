import { I18nProvider } from "@lingui/react";
import type { DashboardCardItem, ThreadMessage } from "@rakazo/contracts";
import { WORKSPACE_APPS } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { bootstrapI18n, i18n } from "../../src/lib/locale/i18n";
import { SpaceRpcProvider } from "../../src/lib/query/space-rpc";
import { AppRailLayout } from "../../src/pages/shell/app-rail";
import { DashboardPage } from "../../src/pages/space/Dashboard";
import "../../src/styles.css";

const params = new URLSearchParams(location.search);
const theme = params.get("theme") ?? "light";
const startEmpty = params.get("empty") === "1";
document.documentElement.dataset.theme = theme;
document.documentElement.classList.toggle("dark", theme === "dark");

const now = Date.now();
const ago = (mins: number) => new Date(now - mins * 60_000).toISOString();

const cards: DashboardCardItem[] = [
  {
    id: "msg-1:1",
    messageId: "msg-1",
    seq: 4,
    blockIndex: 1,
    threadId: "thread-ops",
    botId: "bot-ops",
    botName: "Ops Assistant",
    botAvatarColor: "#3b82f6",
    groupId: null,
    groupName: null,
    runId: "run-1",
    runStatus: "waiting_input",
    trigger: "routine",
    createdAt: ago(4),
    status: "pending",
    kind: "ask",
    title: "Send weekly renewal summary to finance@example.com?",
    canAnswer: true,
    block: {
      kind: "ask",
      text: "Send weekly renewal summary to finance@example.com?",
      status: "pending",
      outgoingDraft: {
        source: "Mail",
        values: {
          kind: "email",
          to: "finance@example.com",
          subject: "Weekly Renewal Summary — 14 accounts",
          body: "Hi team,\n\nHere is this week's renewal summary across 14 accounts:\n- 3 renewals require sign-off before Friday\n- All policy totals match the billing sheet\n\nLet me know if you want any adjustments before we send reminders.",
        },
        keys: {
          to: "to",
          subject: "subject",
          body: "body",
        },
      },
      actions: [
        { id: "allow", label: "Send" },
        { id: "deny", label: "Cancel" },
      ],
    },
  },
  {
    id: "msg-2:1",
    messageId: "msg-2",
    seq: 7,
    blockIndex: 1,
    threadId: "thread-release",
    botId: "bot-release",
    botName: "Release Bot",
    botAvatarColor: "#10b981",
    groupId: null,
    groupName: null,
    runId: "run-2",
    runStatus: "waiting_input",
    trigger: "webhook",
    createdAt: ago(18),
    status: "pending",
    kind: "ask",
    title: "Allow Shell?",
    canAnswer: true,
    block: {
      kind: "ask",
      approvalEffectId: "eff-shell-1",
      text: "Allow Shell?",
      detail: "pnpm --filter @example/app deploy --env staging",
      detailFormat: "code",
      status: "pending",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "always", label: "Always allow pnpm" },
        { id: "deny", label: "Deny" },
      ],
    },
  },
  {
    id: "msg-3:0",
    messageId: "msg-3",
    seq: 3,
    blockIndex: 0,
    threadId: "thread-support",
    botId: "bot-support",
    botName: "Support Triage",
    botAvatarColor: "#f59e0b",
    groupId: null,
    groupName: null,
    runId: "run-3",
    runStatus: "waiting_input",
    trigger: "bot_message",
    createdAt: ago(52),
    status: "pending",
    kind: "ask",
    title: "Which priority should I assign to ticket #4821?",
    canAnswer: true,
    block: {
      kind: "ask",
      text: "Which priority should I assign to ticket #4821?",
      status: "pending",
      actions: [
        { id: "p1", label: "High — page on-call" },
        { id: "p2", label: "Normal — next business day" },
      ],
    },
  },
];

const threadMessages: Record<string, ThreadMessage[]> = {
  "bot-ops": [
    {
      id: "msg-0",
      threadId: "thread-ops",
      seq: 2,
      role: "bot",
      blocks: [
        {
          kind: "routine_event",
          change: "enabled",
          name: "Daily Renewal Check",
        },
      ],
      createdAt: ago(6),
    },
    {
      id: "msg-0b",
      threadId: "thread-ops",
      seq: 3,
      role: "bot",
      blocks: [
        {
          kind: "text",
          text: "Checked 14 accounts due this month. 3 renewals need sign-off before Friday and all totals match the billing sheet.",
        },
      ],
      createdAt: ago(5),
    },
    {
      id: "msg-1",
      threadId: "thread-ops",
      seq: 4,
      role: "bot",
      runId: "run-1",
      blocks: [
        {
          kind: "text",
          text: "I drafted the weekly summary email for the finance team — ready to send once you approve.",
        },
        cards[0]!.block,
      ],
      createdAt: ago(4),
    },
  ],
  "bot-release": [
    {
      id: "msg-2a",
      threadId: "thread-release",
      seq: 6,
      role: "bot",
      blocks: [
        {
          kind: "text",
          text: "CI passed on main (all 142 tests green). Ready to push the staging release.",
        },
      ],
      createdAt: ago(19),
    },
    {
      id: "msg-2",
      threadId: "thread-release",
      seq: 7,
      role: "bot",
      runId: "run-2",
      blocks: [cards[1]!.block],
      createdAt: ago(18),
    },
  ],
  "bot-support": [
    {
      id: "msg-3a",
      threadId: "thread-support",
      seq: 2,
      role: "user",
      blocks: [{ kind: "text", text: "Flag any billing bugs from enterprise accounts." }],
      createdAt: ago(55),
    },
    {
      id: "msg-3",
      threadId: "thread-support",
      seq: 3,
      role: "bot",
      runId: "run-3",
      blocks: [
        {
          kind: "text",
          text: "Ops Assistant forwarded ticket #4821 — an enterprise customer saw a duplicate invoice PDF.",
        },
        cards[2]!.block,
      ],
      createdAt: ago(52),
    },
  ],
};

const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const pathname = new URL(url, location.origin).pathname;
  const bodyText = typeof init?.body === "string" ? init.body : "{}";
  const parsed = JSON.parse(bodyText) as { json?: Record<string, unknown> };
  const payload = parsed.json ?? {};

  if (pathname.endsWith("/rpc/dashboard/list")) {
    const status = (payload.status as "pending" | "resolved") ?? "pending";
    const botId = payload.botId as string | undefined;
    const activeCards = startEmpty ? [] : cards;
    const pendingCount = activeCards.filter((c) => c.status === "pending").length;
    const matchingStatus = activeCards.filter((c) => c.status === status);
    const bots = [...new Map(matchingStatus.map((c) => [c.botId, c.botName])).entries()].map(
      ([id, name]) => ({ id, name }),
    );
    const items = matchingStatus.filter((c) => !botId || c.botId === botId);
    return new Response(JSON.stringify({ json: { items, pendingCount, bots } }), {
      headers: { "content-type": "application/json" },
    });
  }

  if (pathname.endsWith("/rpc/threads/messages")) {
    const botId = (payload.botId as string) ?? "bot-ops";
    const messages = threadMessages[botId] ?? [];
    return new Response(
      JSON.stringify({
        json: {
          threadId: `thread-${botId}`,
          messages,
          olderCursor: null,
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
  }

  if (pathname.endsWith("/rpc/dashboard/dismiss")) {
    const messageId = payload.messageId as string;
    const blockIndex = payload.blockIndex as number;
    for (const card of cards) {
      if (card.messageId === messageId && card.blockIndex === blockIndex) {
        card.status = "resolved";
        card.canAnswer = false;
        if (card.block.kind === "ask") {
          card.block = { ...card.block, status: "answered", dismissed: true };
        }
      }
    }
    return new Response(JSON.stringify({ json: { ok: true, status: "dismissed" } }), {
      headers: { "content-type": "application/json" },
    });
  }

  if (pathname.endsWith("/rpc/threads/answer")) {
    const messageId = payload.messageId as string;
    const answer = typeof payload.answer === "string" ? payload.answer : "Approved";
    for (const card of cards) {
      if (card.messageId === messageId && card.block.kind === "ask") {
        card.status = "resolved";
        card.canAnswer = false;
        card.block = { ...card.block, status: "answered", answer };
      }
    }
    return new Response(JSON.stringify({ json: { ok: true } }), {
      headers: { "content-type": "application/json" },
    });
  }

  if (pathname.endsWith("/rpc/notifications/subscribe")) {
    return new Response(new ReadableStream({ start() {} }), {
      headers: { "content-type": "text/event-stream" },
    });
  }

  return origFetch(input, init);
};

async function mount() {
  await bootstrapI18n();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  createRoot(document.getElementById("root")!).render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <SpaceRpcProvider spaceId="space-fixture">
          <MemoryRouter initialEntries={["/app/dashboard"]}>
            <Routes>
              <Route element={<AppRailLayout apps={WORKSPACE_APPS.slice(0, 3)} />}>
                <Route path="/app/dashboard" element={<DashboardPage />} />
                <Route path="/app/*" element={<DashboardPage />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </SpaceRpcProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

void mount();
