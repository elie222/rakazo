import { I18nProvider } from "@lingui/react";
import type { ThreadMessage } from "@rakazo/contracts";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { bootstrapI18n, i18n } from "../../src/lib/locale/i18n";
import { applyResolvedAppearance } from "../../src/lib/preferences/ui-appearance";
import { queryClient } from "../../src/lib/query/query";
import "../../src/styles.css";
import { BOT, FixtureTranscript } from "./thread-fixture";

const markdown = `English lead-in paragraph.

| منبع | آخرین تاریخ محتوا |
|---|---|
| The Hacker News | ۵ دسامبر |
| CISA KEV | نسخهٔ ۲۰۲۶.۱۲.۰۴ |

| Item | Qty |
|---|---|
| Apple | 5 |`;

const messages: ThreadMessage[] = [
  {
    id: "message-1",
    threadId: "thread-1",
    seq: 1,
    role: "user",
    blocks: [{ kind: "text", text: "Show me tables in Persian and English." }],
    createdAt: "2026-10-26T09:01:00.000Z",
  },
  {
    id: "message-2",
    threadId: "thread-1",
    seq: 2,
    role: "bot",
    blocks: [{ kind: "text", text: markdown }],
    botId: BOT.botId,
    createdAt: "2026-10-26T09:02:00.000Z",
  },
];

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (url.pathname.startsWith("/rpc/"))
    return Response.json({ json: { message: "Not available in the fixture" } }, { status: 503 });
  return realFetch(input, init);
};

await bootstrapI18n("en");
applyResolvedAppearance("light");
createRoot(document.getElementById("root")!).render(
  <I18nProvider i18n={i18n}>
    <QueryClientProvider client={queryClient}>
      <FixtureTranscript messages={messages} running={false} showToolActivity />
    </QueryClientProvider>
  </I18nProvider>,
);
