import { messages } from "@autobots/i18n/locales/en/messages.po";
import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { createRoot } from "react-dom/client";
import { WindowChrome } from "../../src/components/WindowChrome";
import "../../src/styles.css";

const i18n = setupI18n({
  locale: "en",
  messages: { en: messages } as NonNullable<Parameters<typeof setupI18n>[0]>["messages"],
});
document.documentElement.dataset.theme = "dark";
createRoot(document.getElementById("root")!).render(
  <I18nProvider i18n={i18n}>
    <header className="app-drag flex w-64 items-center gap-2 border-b bg-sidebar px-3 py-2.5">
      <WindowChrome />
      <h1 className="text-body font-medium">Chats</h1>
    </header>
  </I18nProvider>,
);
