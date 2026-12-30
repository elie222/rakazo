import { I18nProvider } from "@lingui/react";
import type { ThreadMessage } from "@rakazo/contracts";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { bootstrapI18n, i18n } from "../../src/lib/locale/i18n";
import { applyResolvedAppearance } from "../../src/lib/preferences/ui-appearance";
import { queryClient } from "../../src/lib/query/query";
import "../../src/styles.css";
import { BOT, FixtureTranscript } from "./thread-fixture";

const markdown = `worldranklist: لينك الليكدإن اللي بعته باسم OTG مش RiwaQ، والفورم طالب تحديداً. أعمل إيه؟

API: هذه صفحة التعليمات الخاصة بالفريق بالكامل https://example.com/x?tracking=abcdefghijklmnopqrstuvwxyz

Here are the options.

- Check the LinkedIn page.
- OTG صفحة رواق موجودة على لينكدإن.
- Setup
  # هذا عنوان عربي طويل
- > هذا اقتباس عربي طويل`;

const askMessageId = "message-2";
const messages: ThreadMessage[] = [
  {
    id: "message-1",
    threadId: "thread-1",
    seq: 1,
    role: "bot",
    botId: BOT.botId,
    blocks: [{ kind: "text", text: markdown }],
    createdAt: "2026-10-26T09:01:00.000Z",
  },
  {
    id: askMessageId,
    threadId: "thread-1",
    seq: 2,
    role: "bot",
    botId: BOT.botId,
    blocks: [
      {
        kind: "ask",
        text: "أعمل إيه بخصوص صفحة رواق؟",
        detail: "OTG لينك الليكدإن اللي بعته باسم مش RiwaQ والفورم طالب تحديداً",
        status: "pending",
        actions: [
          { id: "skip", label: "OTG صفحة رواق - سيبه وجرّب من غير IG/X" },
          { id: "send", label: "Send it" },
        ],
      },
    ],
    createdAt: "2026-10-26T09:02:00.000Z",
  },
  {
    id: "message-3",
    threadId: "thread-1",
    seq: 3,
    role: "bot",
    botId: BOT.botId,
    blocks: [
      {
        kind: "ask",
        approvalEffectId: "effect-1",
        text: "Run on your computer?",
        detail: 'echo "هذه رسالة طويلة باللغة العربية"',
        detailFormat: "code",
        status: "pending",
        actions: [
          { id: "allow", label: "Allow in this space" },
          { id: "deny", label: "Deny" },
        ],
      },
    ],
    createdAt: "2026-10-26T09:03:00.000Z",
  },
  {
    id: "message-4",
    threadId: "thread-1",
    seq: 4,
    role: "user",
    blocks: [
      {
        kind: "text",
        text: "API را بررسی کن و نتیجه را بنویس https://example.com/reports/weekly-summary-for-the-team",
      },
    ],
    createdAt: "2026-10-26T09:04:00.000Z",
  },
];

await bootstrapI18n("en");
applyResolvedAppearance("light");
createRoot(document.getElementById("root")!).render(
  <I18nProvider i18n={i18n}>
    <QueryClientProvider client={queryClient}>
      <FixtureTranscript
        messages={messages}
        answerableAskIds={new Set([askMessageId, "message-3"])}
        running={false}
        showToolActivity
      />
    </QueryClientProvider>
  </I18nProvider>,
);
