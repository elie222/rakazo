import { I18nProvider } from "@lingui/react";
import type { MessageBlock } from "@rakazo/contracts";
import { createRoot } from "react-dom/client";
import { AskCard } from "../../src/components/messages/AskCard";
import { bootstrapI18n, i18n } from "../../src/lib/locale/i18n";
import "../../src/styles.css";

// The card suggest_approval_rule posts, as the server's approval card builder returns it.
const pending: Extract<MessageBlock, { kind: "ask" }> = {
  kind: "ask",
  approvalEffectId: "fixture-effect",
  text: "Always allow “Shell”?",
  detail: [
    "Now: no rule; the approval mode decides",
    "Applies to: your bots in every Space that follows your account approvals",
    "Why: You asked me to stop asking before each command.",
    "You can change it later in Settings → Approvals.",
  ].join("\n"),
  detailFormat: "text",
  status: "pending",
  actions: [
    { id: "allow", label: "Apply now" },
    { id: "deny", label: "Deny" },
  ],
};
const answered = new URLSearchParams(location.search).has("answered");
const block = answered ? { ...pending, status: "answered" as const, answer: "allow" } : pending;

void bootstrapI18n("en").then(() => {
  createRoot(document.getElementById("root")!).render(
    <I18nProvider i18n={i18n}>
      <main className="mx-auto max-w-xl p-6">
        <AskCard
          block={block}
          canAnswer={!answered}
          canDismiss={false}
          onAnswer={async () => undefined}
          onDismiss={async () => undefined}
        />
      </main>
    </I18nProvider>,
  );
});
