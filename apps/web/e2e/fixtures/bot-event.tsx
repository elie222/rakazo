import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { BotEventOverlay } from "../../src/pages/shell/events/BotEventOverlay";
import "../../src/styles.css";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const colors: Record<string, string> = {
  monitor: "#14b8a6",
  logger: "#8b5cf6",
  reporter: "#22c55e",
  pager: "#f97316",
};
createRoot(document.getElementById("root")!).render(
  <I18nProvider i18n={i18n}>
    <QueryClientProvider client={client}>
      <BotEventOverlay
        botId="monitor"
        botName="Monitor"
        eventId="event"
        from={
          new URLSearchParams(location.search).has("from")
            ? { peerBotId: "reporter", peerBotName: "Reporter" }
            : null
        }
        peerBot={(botId) => (colors[botId] ? { color: colors[botId] } : undefined)}
        onOpenPeer={(peer) => {
          document.body.dataset.openedPeer = peer.peerBotName;
        }}
        onBack={() => {
          document.body.dataset.back = "true";
        }}
        onClose={() => undefined}
      />
    </QueryClientProvider>
  </I18nProvider>,
);
