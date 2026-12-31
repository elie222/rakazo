// @vitest-environment ctrl-dom
import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { Space } from "@rakazo/contracts";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useInboxNavigation } from "./use-sidebar-scroll";
import { useSidebarView } from "./use-sidebar-view";

function space(id: string): Space {
  return {
    id,
    name: id,
    inboxOrganization: { id, name: id },
    isDefault: true,
    hasContent: false,
    bots: [],
    groups: [],
    botSections: [],
    externalConversations: [],
  };
}

it("waits for a fresh roster before clearing the inbox filter on a Space switch", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const i18n = setupI18n({ locale: "en", messages: { en: {} } });
  const work = space("work");
  const both = [space("home"), work];

  type Roster = { spaces: Space[]; refreshed: boolean };

  function Page({ epoch, ...roster }: Roster & { epoch: number }) {
    const inbox = useInboxNavigation();
    return <Sidebar key={epoch} {...roster} {...inbox} />;
  }

  function Sidebar({
    spaces,
    refreshed,
    filter,
    setFilter,
  }: Roster & ReturnType<typeof useInboxNavigation>) {
    const view = useSidebarView({
      filter,
      setFilter,
      userId: undefined,
      bootstrapMe: null,
      isMobile: false,
      spaces,
      roster: { rosterRefreshed: refreshed, retryTray: useRef(null) },
      bots: [],
      groups: [],
      botSections: [],
      searchQuery: "",
      now: 0,
      openSpaceChat: useRef(() => {}),
    });
    return (
      <button type="button" onClick={() => setFilter("work")}>
        {view.inbox.selected?.label}
      </button>
    );
  }

  async function render(spaces: Space[], refreshed: boolean, epoch = 1) {
    await act(async () => {
      root.render(
        <I18nProvider i18n={i18n}>
          <Page epoch={epoch} spaces={spaces} refreshed={refreshed} />
        </I18nProvider>,
      );
    });
  }

  try {
    await render(both, true, 0);
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toBe("work");
    await render([work], false);
    await render(both, true);
    expect(host.textContent).toBe("work");
    await render([work], true);
    await render(both, true);
    expect(host.textContent).toBe("");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
