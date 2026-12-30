// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { spaceQueries } from "../../lib/query/query";
import { PointAskSettings } from "./PointAskSettings";

it("enables computer access inline and offers voice setup only when needed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("rakazoDesktop", { platform: "darwin", pointAskSettings: {} });
  i18n.load("en", {});
  i18n.activate("en");
  const host = document.createElement("div");
  const root = createRoot(host);
  const open = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  client.setQueryData(["desktop", "pointAskSettings"], {
    tray: true,
    shortcut: false,
    accelerator: "Alt+Space",
  });
  const setAllowed = vi.fn(async () => {});
  client.setQueryData([...spaceQueries(null, null).me.queryKey()], { phoneCallsEnabled: true });
  async function show(allowed: boolean, realtime: boolean, realtimeOnly?: boolean) {
    client.setQueryData(["user:", "thisComputer"], { allowed, setAllowed });
    client.setQueryData(spaceQueries(null, null).voice.status.queryKey(), {
      ready: true,
      configured: true,
      transcribe: true,
      provider: "test",
      voiceId: "test",
      realtime,
      realtimeOnly,
    });
    await act(async () =>
      root.render(
        <I18nProvider i18n={i18n}>
          <QueryClientProvider client={client}>
            <PointAskSettings
              key={[allowed, realtime, realtimeOnly].join()}
              onSectionChange={open}
            />
          </QueryClientProvider>
        </I18nProvider>,
      ),
    );
    return host.querySelectorAll<HTMLButtonElement>("button:not([role])");
  }
  try {
    await show(false, false);
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-testid="this-computer-toggle"]')!.click(),
    );
    expect(setAllowed).toHaveBeenCalledWith(true);
    expect(open).not.toHaveBeenCalled();
    const voice = await show(true, false);
    expect(voice).toHaveLength(1);
    voice[0]!.click();
    expect(open).toHaveBeenLastCalledWith("voice");
    expect(await show(true, true)).toHaveLength(0);
    // Calls on a ChatGPT sign-in cannot act on the screen.
    expect(await show(true, true, true)).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});
