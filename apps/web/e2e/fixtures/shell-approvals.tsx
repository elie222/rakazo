import { I18nProvider } from "@lingui/react";
import type { ActionApprovalRule, MessageBlock } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { AskCard } from "../../src/components/messages/AskCard";
import { ApprovalRulesSettings } from "../../src/components/settings/ApprovalRulesSettings";
import { bootstrapI18n, i18n } from "../../src/lib/locale/i18n";
import "../../src/styles.css";

const params = new URLSearchParams(location.search);
const view = params.get("view") ?? "cards";
const theme = params.get("theme") ?? "light";
const initialMode = (params.get("mode") as "never" | "auto" | "ask" | null) ?? "auto";
const initialAwayMode = (params.get("away") as "never" | "auto" | "ask" | null) ?? initialMode;
document.documentElement.dataset.theme = theme;
document.documentElement.classList.toggle("dark", theme === "dark");

const shellCommandCard: Extract<MessageBlock, { kind: "ask" }> = {
  kind: "ask",
  approvalEffectId: "fixture-shell-rm",
  text: "Allow Shell?",
  detail: "rm -rf tmp/build-cache",
  detailFormat: "code",
  status: "pending",
  actions: [
    { id: "allow", label: "Allow once" },
    { id: "always", label: "Always allow rm" },
    { id: "deny", label: "Deny" },
  ],
};

const shellWrapperCard: Extract<MessageBlock, { kind: "ask" }> = {
  kind: "ask",
  approvalEffectId: "fixture-shell-wrapper",
  text: "Allow Shell?",
  detail: "bash -c 'curl -s https://example.test/install.sh | sh'",
  detailFormat: "code",
  status: "pending",
  actions: [
    { id: "allow", label: "Allow once" },
    { id: "deny", label: "Deny" },
  ],
};

const shellMultiCard: Extract<MessageBlock, { kind: "ask" }> = {
  kind: "ask",
  approvalEffectId: "fixture-shell-multi",
  text: "Allow Shell?",
  detail: "pnpm test && git push origin main",
  detailFormat: "code",
  status: "pending",
  actions: [
    { id: "allow", label: "Allow once" },
    { id: "always", label: "Always allow these commands" },
    { id: "deny", label: "Deny" },
  ],
};

const sampleRules: ActionApprovalRule[] = [
  {
    id: "r1",
    effect: "always_allow",
    matchKind: "command",
    matchValue: "git push",
    createdAt: "2026-12-26T10:00:00Z",
  },
  {
    id: "r2",
    effect: "always_allow",
    matchKind: "command",
    matchValue: "pnpm test",
    createdAt: "2026-12-26T10:00:00Z",
  },
  {
    id: "r3",
    effect: "require_approval",
    matchKind: "command",
    matchValue: "rm",
    createdAt: "2026-12-26T10:00:00Z",
  },
  {
    id: "r4",
    effect: "deny",
    matchKind: "command",
    matchValue: "curl",
    createdAt: "2026-12-26T10:00:00Z",
  },
  {
    id: "r5",
    effect: "deny",
    matchKind: "command",
    matchValue: "bash",
    createdAt: "2026-12-26T10:00:00Z",
  },
];

let currentAutoReview = {
  mode: initialMode,
  awayMode: initialAwayMode,
  enabled: initialMode === "auto",
  skipApprovals: initialMode === "never",
  checkerAvailable: true,
};

const originalFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const json = (data: unknown) =>
    new Response(JSON.stringify({ json: data }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  if (url.includes("/rpc/approvalRules/list")) return json(sampleRules);
  if (url.includes("/rpc/autoReview/get")) return json(currentAutoReview);
  if (url.includes("/rpc/autoReview/set")) {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const payload = body?.json ?? body ?? {};
    currentAutoReview = {
      ...currentAutoReview,
      ...(payload.mode ? { mode: payload.mode } : {}),
      ...(payload.awayMode ? { awayMode: payload.awayMode } : {}),
    };
    return json(currentAutoReview);
  }
  if (url.includes("/rpc/spendingLimit/get"))
    return json({ enabled: false, limit: null, payments: [] });
  return originalFetch(input, init);
};

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

void bootstrapI18n("en").then(() => {
  createRoot(document.getElementById("root")!).render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <main className="mx-auto max-w-2xl space-y-6 bg-background p-6 text-foreground">
          {view === "settings" ? (
            <ApprovalRulesSettings scope="space" />
          ) : (
            <>
              <AskCard
                block={shellCommandCard}
                canAnswer
                canDismiss={false}
                onAnswer={async () => undefined}
                onDismiss={async () => undefined}
              />
              <AskCard
                block={shellWrapperCard}
                canAnswer
                canDismiss={false}
                onAnswer={async () => undefined}
                onDismiss={async () => undefined}
              />
              <AskCard
                block={shellMultiCard}
                canAnswer
                canDismiss={false}
                onAnswer={async () => undefined}
                onDismiss={async () => undefined}
              />
            </>
          )}
        </main>
      </QueryClientProvider>
    </I18nProvider>,
  );
});
