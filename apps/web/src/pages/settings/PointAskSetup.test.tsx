// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { spaceQueries } from "../../lib/query/query";
import { PointAskSettings } from "./PointAskSettings";

it("routes to only the next missing live control setting with the shortcut off", async () => {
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
  async function show(allowed: boolean, realtime: boolean) {
    client.setQueryData(["user:", "thisComputer"], { allowed });
    client.setQueryData(spaceQueries(null, null).voice.status.queryKey(), {
      ready: true,
      configured: true,
      transcribe: true,
      provider: "test",
      voiceId: "test",
      realtime,
    });
    await act(async () =>
      root.render(
        <I18nProvider i18n={i18n}>
          <QueryClientProvider client={client}>
            <PointAskSettings
              key={String(allowed) + String(realtime)}
              callsEnabled
              onSectionChange={open}
            />
          </QueryClientProvider>
        </I18nProvider>,
      ),
    );
    return host.querySelectorAll<HTMLButtonElement>("button:not([role=switch])");
  }
  try {
    const computer = await show(false, false);
    expect(computer).toHaveLength(1);
    computer[0]!.click();
    expect(open).toHaveBeenLastCalledWith("computer");
    const voice = await show(true, false);
    expect(voice).toHaveLength(1);
    voice[0]!.click();
    expect(open).toHaveBeenLastCalledWith("voice");
    expect(await show(true, true)).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});
